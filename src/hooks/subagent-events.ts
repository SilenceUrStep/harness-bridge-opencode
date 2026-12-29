/**
 * hooks/subagent-events.ts — subagent_spawned/progress/ended 辅助通道钩子（03 §2.2；P0-3 任务书 §2）。
 *
 * 定位：主通道 = agent events lifecycle 流（宿主 ACP spawn 不派发 subagent 钩子——
 * 旧仓 official-collector 实锤）；本模块为辅助通道：
 * - spawned → 台账补 sessionKey 映射（runId/label → running 任务，回填 sessionId）
 * - progress → 追加进度事件（started 相位兼做映射回补——ACP 路径只有 progress(started)；
 *   sessionId 不匹配的帧丢弃并计数，防串台）
 * - ended → 按 outcome 枚举 ok/error/timeout/killed/reset/deleted 结算
 *   （reset/deleted → lost 附原因；未知枚举 fail-loud 记录原文、不定态）
 *
 * 三路终态结算幂等（先到先得，终态不覆写）由 core/ledger.updateTaskStatus
 * 的 terminal-settled 保护承担；结算结果经 onSettled 回调交 index.ts 装配层
 * 接告警（hooks 不 import observability/——依赖规则）。
 *
 * 全链路 fail-open：任何异常不抛出，不阻断宿主。
 * 依赖规则：hooks/ 只依赖 core/ 与本目录。
 */

import type { Ledger, StatusUpdateResult } from '../core/ledger.js';
import { isTerminalTaskStatus, type TaskRecord, type TaskStatus } from '../core/types.js';

// ---------------------------------------------------------------------------
// 宽松事件形状（对宿主 SDK 结构兼容：字段全可选，运行时窄化）
// ---------------------------------------------------------------------------

export interface SubagentSpawnEvent {
  runId?: string;
  childSessionKey?: string;
  agentId?: string;
  label?: string;
  mode?: string;
  resolvedModel?: string;
  resolvedProvider?: string;
}

export interface SubagentProgressEvent {
  phase?: string;
  runId?: string;
  childSessionKey?: string;
  outcome?: string;
}

export interface SubagentEndEvent {
  runId?: string;
  childSessionKey?: string;
  targetSessionKey?: string;
  targetKind?: string;
  reason?: string;
  endedAt?: number;
  outcome?: string;
  error?: string;
}

export interface SubagentCtx {
  requesterSessionKey?: string;
  sessionKey?: string;
}

/** 宿主 agent events lifecycle 流事件（streams:["lifecycle"]）——旧插件实测形状 */
export interface AgentLifecycleEvent {
  stream?: string;
  sessionKey?: string;
  data?: {
    phase?: string;
    stopReason?: string;
    timeoutPhase?: string;
    error?: string;
    aborted?: boolean;
    terminalReply?: { disposition?: string; text?: string };
  };
}

// ---------------------------------------------------------------------------
// outcome 枚举映射（01 §1.7 / 03 §2.2：ok/error/timeout/killed/reset/deleted）
// ---------------------------------------------------------------------------

export type SubagentOutcome =
  | 'ok'
  | 'error'
  | 'timeout'
  | 'killed'
  | 'reset'
  | 'deleted'
  /** 未知枚举：不定态（fail-loud 记录原文，终态留给主通道） */
  | 'unknown';

export interface OutcomeMapping {
  /** null = 不结算（unknown 原文记录后终态留给主通道/lifecycle 流） */
  status: TaskStatus | null;
  reason: string;
  alertWorthy: boolean;
}

/** 单个 outcome → 台账状态映射 + 是否告警（killed/error/timeout 失败必推口径见 alert.ts） */
export function mapOutcome(outcome: string | undefined): OutcomeMapping {
  switch (outcome) {
    case 'ok':
      return { status: 'success', reason: '子代理正常结束（outcome=ok）', alertWorthy: false };
    case 'error':
      return { status: 'failed', reason: '子代理执行出错（outcome=error）', alertWorthy: true };
    case 'timeout':
      return { status: 'timeout', reason: '子代理超时（outcome=timeout）', alertWorthy: true };
    case 'killed':
      return { status: 'failed', reason: '子代理被终止（outcome=killed）', alertWorthy: true };
    case 'reset':
      return { status: 'lost', reason: '会话被重置（outcome=reset）——终态标 lost 附原因', alertWorthy: true };
    case 'deleted':
      return { status: 'lost', reason: '会话被删除（outcome=deleted）——终态标 lost 附原因', alertWorthy: true };
    default:
      return { status: null, reason: `未知 outcome「${String(outcome)}」——fail-loud 记录原文，终态留给主通道`, alertWorthy: false };
  }
}

// ---------------------------------------------------------------------------
// 结算信息（index.ts 装配层据此接告警/成功通知）
// ---------------------------------------------------------------------------

export interface SettledInfo {
  taskId: string;
  record: TaskRecord;
  outcome: SubagentOutcome;
  mapping: OutcomeMapping;
  /** true = 本次结算实际写入（false = 终态已先到先得，幂等跳过） */
  applied: boolean;
  source: 'subagent_spawned' | 'subagent_progress' | 'subagent_ended' | 'agent_lifecycle';
}

export interface SubagentCollectorDeps {
  ledger: () => Ledger;
  now?: () => number;
  /** 终态结算回调（index.ts 接告警；回调异常不影响钩子） */
  onSettled?: (info: SettledInfo) => void;
  /** 未知 outcome fail-loud 出口 */
  onUnknownOutcome?: (info: { taskId: string | null; outcome: string }) => void;
  /** subagent_ended 无匹配任务留痕出口（排障：区分「事件未派发」与「派发未匹配」） */
  onEndedUnmatched?: (info: { runId: string | null; childSessionKey: string | null; outcome: string }) => void;
  /** fail-open 留痕出口（不抛出） */
  onError?: (err: unknown, hook: string) => void;
}

export interface SubagentCollectorStats {
  spawnMapped: number;
  spawnUnmatched: number;
  progressEvents: number;
  progressDropped: number;
  endedSettled: number;
  endedSkippedTerminal: number;
  endedUnmatched: number;
  unknownOutcomes: number;
}

function firstString(...values: readonly unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/**
 * 事件 → 台账 running 任务匹配（辅助通道映射键，优先级从高到低）：
 * ① meta.runId === event.runId ② sessionId === event.runId ③ meta.label === event.label
 * ④ childSessionKey 已在台账 sessionId（progress/ended 场景）
 */
export function matchTaskForEvent(
  ledger: Ledger,
  event: { runId?: string; label?: string; childSessionKey?: string },
): TaskRecord | null {
  const runId = firstString(event.runId);
  const label = firstString(event.label);
  const childKey = firstString(event.childSessionKey);
  const running = ledger.listTasks({ status: 'running' });
  const byKey = (key: string, value: string): TaskRecord | null =>
    running.find((rec) => keyOf(rec, key) === value) ?? null;
  if (runId !== null) {
    const byMetaRunId = byKey('runId', runId);
    if (byMetaRunId !== null) return byMetaRunId;
    const bySession = running.find((rec) => rec.sessionId === runId);
    if (bySession !== undefined) return bySession;
  }
  if (childKey !== null) {
    const byChild = running.find((rec) => rec.sessionId === childKey);
    if (byChild !== undefined) return byChild;
  }
  if (label !== null) {
    const byLabel = byKey('label', label);
    if (byLabel !== null) return byLabel;
  }
  return null;
}

function keyOf(rec: TaskRecord, key: string): string {
  const value = rec.meta?.[key];
  return typeof value === 'string' ? value : '';
}

/**
 * lifecycle 流 phase:end/error 数据 → 官方 outcome 枚举（旧插件 official-collector 同款映射）：
 * 超时终态（timeoutPhase 或 stopReason=timeout）→ timeout；有 error 文本 → error；
 * aborted → cancelled；有 stopReason 或 terminalReply → ok；其余 → unknown（不定态，
 * 终态留给 subagent_ended / lost-sweep，不瞎判）。
 */
export function lifecycleToOutcome(
  data: AgentLifecycleEvent['data'],
): 'ok' | 'error' | 'timeout' | 'cancelled' | 'unknown' {
  if (!data) return 'unknown';
  if (data.timeoutPhase || data.stopReason === 'timeout') return 'timeout';
  if (data.error && data.error.trim() !== '') return 'error';
  if (data.aborted) return 'cancelled';
  if (data.stopReason || data.terminalReply) return 'ok';
  return 'unknown';
}

/** sessionKey 串台防御：任务已知 sessionKey 与事件 childSessionKey 不匹配 → 丢弃 */
function isForeignFrame(rec: TaskRecord, childSessionKey: string | null): boolean {
  if (childSessionKey === null) return false;
  const known = rec.sessionId ?? keyOf(rec, 'sessionKey');
  return known !== '' && known !== childSessionKey;
}

// ---------------------------------------------------------------------------
// 采集器（index.ts register 时创建；三钩子共享匹配与计数）
// ---------------------------------------------------------------------------

export interface SubagentCollector {
  onSpawned: (event: SubagentSpawnEvent, ctx?: SubagentCtx) => Promise<void>;
  onProgress: (event: SubagentProgressEvent, ctx?: SubagentCtx) => Promise<void>;
  onEnded: (event: SubagentEndEvent, ctx?: SubagentCtx) => Promise<void>;
  onLifecycleEvent: (event: AgentLifecycleEvent) => Promise<void>;
  /** 串台丢弃/未匹配等计数（排障观测用） */
  stats: () => SubagentCollectorStats;
}

export function createSubagentCollector(deps: SubagentCollectorDeps): SubagentCollector {
  const now = deps.now ?? Date.now;
  const stats: SubagentCollectorStats = {
    spawnMapped: 0,
    spawnUnmatched: 0,
    progressEvents: 0,
    progressDropped: 0,
    endedSettled: 0,
    endedSkippedTerminal: 0,
    endedUnmatched: 0,
    unknownOutcomes: 0,
  };

  const safeRun = async (hook: string, body: () => void): Promise<void> => {
    try {
      body();
    } catch (err) {
      try {
        deps.onError?.(err, hook);
      } catch {
        // 留痕出口自身失败：静默（fail-open）
      }
    }
  };

  /** spawned/progress(started)：补 sessionKey 映射（幂等：已映射不覆写） */
  const mapSessionKey = (
    hook: 'subagent_spawned' | 'subagent_progress',
    event: SubagentSpawnEvent & SubagentProgressEvent,
  ): void => {
    const ledger = deps.ledger();
    const rec = matchTaskForEvent(ledger, event);
    const childSessionKey = firstString(event.childSessionKey);
    if (rec === null) {
      stats.spawnUnmatched += 1;
      return;
    }
    if (isForeignFrame(rec, childSessionKey)) {
      stats.progressDropped += 1; // 串台帧：丢弃并计数（03 §2.2）
      return;
    }
    const metaPatch: Record<string, unknown> = {};
    const runId = firstString(event.runId);
    if (runId !== null && typeof rec.meta?.['runId'] !== 'string') metaPatch['runId'] = runId;
    if (childSessionKey !== null) metaPatch['sessionKey'] = childSessionKey;
    if (firstString(event.agentId) !== null) metaPatch['agentId'] = firstString(event.agentId);
    if (firstString(event.resolvedModel) !== null) metaPatch['resolvedModel'] = firstString(event.resolvedModel);

    // running → running 状态原位补丁（sessionId 缺失才回填，已映射不覆写）
    const result = ledger.updateTaskStatus(rec.id, 'running', {
      sessionId: rec.sessionId ?? childSessionKey,
      meta: metaPatch,
    });
    if (result.applied) {
      ledger.appendEvent(rec.id, 'spawned', {
        hook,
        runId: runId,
        childSessionKey,
        agentId: firstString(event.agentId),
        label: firstString(event.label),
        mode: firstString(event.mode),
        resolvedModel: firstString(event.resolvedModel),
      });
      stats.spawnMapped += 1;
    }
  };

  const settle = (hook: SettledInfo['source'], rec: TaskRecord, mapping: OutcomeMapping, event: SubagentEndEvent, outcome: SubagentOutcome): void => {
    const ledger = deps.ledger();
    const patch = {
      errorText: mapping.status === 'success' ? null : firstString(event.error, mapping.reason),
      endedAt: typeof event.endedAt === 'number' ? event.endedAt : now(),
      meta: { settleSource: hook, outcome },
    };
    const result: StatusUpdateResult = ledger.updateTaskStatus(rec.id, mapping.status as TaskStatus, patch);
    if (result.applied) {
      ledger.appendEvent(rec.id, 'result', {
        hook,
        outcome,
        reason: mapping.reason,
        settledStatus: mapping.status,
      });
      stats.endedSettled += 1;
    } else if (result.reason === 'terminal-settled') {
      stats.endedSkippedTerminal += 1; // 先到先得：终态不覆写（三路结算幂等）
    }
    if (result.applied) {
      try {
        deps.onSettled?.({
          taskId: rec.id,
          record: result.record ?? rec,
          outcome,
          mapping,
          applied: true,
          source: hook,
        });
      } catch {
        // 结算回调失败不影响台账终态（告警链路自身兜底重试）
      }
    }
  };

  const collector: SubagentCollector = {
    async onSpawned(event, ctx) {
      await safeRun('subagent_spawned', () => {
        mapSessionKey('subagent_spawned', { ...event, ...(ctx ?? {}) });
      });
    },

    async onProgress(event, ctx) {
      await safeRun('subagent_progress', () => {
        const ledger = deps.ledger();
        const rec = matchTaskForEvent(ledger, event);
        const childSessionKey = firstString(event.childSessionKey);
        if (rec === null) {
          stats.spawnUnmatched += 1;
          return;
        }
        if (isForeignFrame(rec, childSessionKey)) {
          stats.progressDropped += 1; // sessionId 不匹配帧丢弃+计数（防串台）
          return;
        }
        if (event.phase === 'started') {
          // ACP 路径宿主只派发 progress(started)：兼做 sessionKey 映射回补
          mapSessionKey('subagent_progress', { ...event, ...(ctx ?? {}) });
          return;
        }
        // 非 started 相位：追加进度事件（ended 相位不定态——终态留给 subagent_ended/主通道）
        ledger.appendEvent(rec.id, 'progress', {
          hook: 'subagent_progress',
          phase: event.phase ?? null,
          outcome: firstString(event.outcome),
          runId: firstString(event.runId),
          childSessionKey,
        });
        stats.progressEvents += 1;
      });
    },

    async onEnded(event, ctx) {
      await safeRun('subagent_ended', () => {
        const ledger = deps.ledger();
        const childKey = firstString(event.targetSessionKey) ?? firstString(event.childSessionKey);
        const rec = matchTaskForEvent(ledger, { ...event, runId: firstString(event.runId) ?? undefined, childSessionKey: childKey ?? undefined });
        const rawOutcome = firstString(event.outcome) ?? undefined;
        const mapping = mapOutcome(rawOutcome);
        if (rec === null) {
          // 无匹配任务（辅助通道不建卡，主通道负责）：未知 outcome 仍 fail-loud 留痕
          if (mapping.status === null) {
            stats.unknownOutcomes += 1;
            try {
              deps.onUnknownOutcome?.({ taskId: null, outcome: String(rawOutcome) });
            } catch {
              // ignore
            }
          }
          stats.endedUnmatched += 1;
                    try {
                        deps.onEndedUnmatched?.({
                            runId: firstString(event.runId),
                            childSessionKey: firstString(event.targetSessionKey) ?? firstString(event.childSessionKey),
                            outcome: String(rawOutcome),
                        });
                    }
                    catch {
                        // ignore
                    }
          return;
        }
        if (isTerminalTaskStatus(rec.status)) {
          stats.endedSkippedTerminal += 1; // 已终态：幂等跳过（先到先得）
          return;
        }
        if (mapping.status === null) {
          // 未知枚举：fail-loud 记录原文，不定态（03 §2.2）
          stats.unknownOutcomes += 1;
          ledger.appendEvent(rec.id, 'result', {
            hook: 'subagent_ended',
            unknownOutcome: true,
            rawOutcome: String(rawOutcome),
            reason: mapping.reason,
          });
          try {
            deps.onUnknownOutcome?.({ taskId: rec.id, outcome: String(rawOutcome) });
          } catch {
            // ignore
          }
          return;
        }
        const outcome = (rawOutcome ?? 'unknown') as SubagentOutcome;
        settle('subagent_ended', rec, mapping, event, outcome);
      });
    },

    async onLifecycleEvent(event: AgentLifecycleEvent) {
      await safeRun('agent_lifecycle', () => {
        if (event.stream && event.stream !== 'lifecycle') return;
        const data = event.data;
        // 终态相位：end（正常/超时）与 error（崩溃/结果错误）；start/model/finishing 中间态不处理
        if (data?.phase !== 'end' && data?.phase !== 'error') return;
        const sessionKey = event.sessionKey?.trim();
        if (!sessionKey) return;
        const outcome = lifecycleToOutcome(data);
        if (outcome === 'unknown') {
          // 无终态证据：不定态（终态留给 subagent_ended / lost-sweep）
          return;
        }
        const ledger = deps.ledger();
        // lifecycle 事件的 runId 是子会话 agent run id（≠ spawn runId，旧插件实测）：
        // 按 sessionKey 匹配（bind 回写过 sessionId/meta.sessionKey 的任务命中）
        const running = ledger.listTasks({ status: 'running' });
        const rec =
          running.find((r) => r.sessionId === sessionKey || keyOf(r, 'sessionKey') === sessionKey) ?? null;
        if (rec === null) return; // 主会话自身 end 相位/未绑定任务：不匹配，静默
        if (isTerminalTaskStatus(rec.status)) return; // 先到先得（三路幂等）
        const mapped: OutcomeMapping = {
          status:
            outcome === 'ok' ? 'success' : outcome === 'error' ? 'failed' : outcome === 'timeout' ? 'timeout' : 'lost',
          reason: `lifecycle 流 phase:${data.phase}（stopReason=${data.stopReason ?? '无'}${data.timeoutPhase ? ` timeoutPhase=${data.timeoutPhase}` : ''}）`,
          alertWorthy: outcome === 'error' || outcome === 'timeout',
        };
        const mappedOutcome: SubagentOutcome = outcome === 'cancelled' ? 'killed' : outcome;
        settle('agent_lifecycle', rec, mapped, { endedAt: now(), error: data.error }, mappedOutcome);
      });
    },

    stats: () => ({ ...stats }),
  };

  return collector;
}
