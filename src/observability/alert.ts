/**
 * observability/alert.ts — 失败告警与完成通知（01 §1.4；03 §2.4；P0-3 任务书 §3）。
 *
 * - 失败必推：timeout/error/killed 全推（台账口径：failed/timeout/lost）
 * - 送达兜底重试：发送失败重试 alertRetry.max（默认 2）次，退避 alertRetry.backoffMs
 * - 仍失败落盘 <dataDir>/pending-alerts/ 待补发（replayPendingAlerts 供定时/手动补发；
 *   定时器挂载留 P0-4）
 * - 成功通知按 successNotifyMinDurationMs 阈值过滤短任务噪音（耗时未知 = 不推）
 * - 告警防重发用 core/dedup claim-then-send：先落盘认领再发送，终态失败释放认领并落盘补发
 *
 * 依赖规则：observability/ 只依赖 core/ 与本目录（发送通道经 notify.ts）。
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkOrCreate, releaseClaim } from '../core/dedup.js';
import { isTerminalTaskStatus, type TaskRecord, type TaskStatus } from '../core/types.js';
import { runNotify, type NotifyPayload, type NotifyResult } from './notify.js';

/** 待补发目录（<dataDir>/pending-alerts/） */
export const PENDING_ALERTS_DIRNAME = 'pending-alerts';
/** 默认送达重试（03 §5.1 alertRetry） */
export const DEFAULT_ALERT_MAX_RETRIES = 2;
export const DEFAULT_ALERT_BACKOFF_MS = 5_000;
/** 成功通知阈值默认 60s（01 §1.4） */
export const DEFAULT_SUCCESS_NOTIFY_MIN_DURATION_MS = 60_000;

/** 告警-worthy 状态：失败必推（timeout/error/killed → failed/timeout/lost） */
export function isAlertWorthyStatus(status: TaskStatus): boolean {
  return status === 'failed' || status === 'timeout' || status === 'lost';
}

export interface AlertDeps {
  dataDir: string;
  /** 发送通道（默认 runNotify；测试注入假通道） */
  send?: (payload: NotifyPayload) => Promise<NotifyResult>;
  /** 送达重试次数（不含首推；默认 2） */
  maxRetries?: number;
  /** 重试退避毫秒（默认 5000） */
  backoffMs?: number;
  /** 成功通知阈值（默认 60000） */
  successNotifyMinDurationMs?: number;
  /** 认领文件基路径（默认 <dataDir>/alerts.claim） */
  claimFile?: string;
  now?: () => number;
  /** 退避 sleep 注入（测试直通） */
  sleep?: (ms: number) => Promise<void>;
}

export interface DispatchAlertResult {
  /** true = 告警链路已触发（含落盘补发）；false = 未触发（不值得/未配置/防重） */
  alerted: boolean;
  delivered: boolean;
  attempts: number;
  spooled: boolean;
  spoolPath: string | null;
  skipped: 'dedup' | 'no-command' | 'not-worthy' | null;
  note: string;
  lastResult: NotifyResult | null;
}

export interface DispatchSuccessResult {
  notified: boolean;
  delivered: boolean;
  skipped: 'threshold' | 'dedup' | 'no-command' | 'not-success' | null;
  note: string;
  lastResult: NotifyResult | null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** 告警 payload（01 §1.4：任务名/标签/状态/耗时/错误摘要/日志文件路径） */
export function buildAlertPayload(task: {
  id: string;
  tag?: string | null;
  title?: string | null;
  status: TaskStatus;
  durationMs?: number | null;
  errorText?: string | null;
}): NotifyPayload & { summary: string } {
  const summary =
    `[harness-bridge-opencode] 任务失败告警：${task.title ?? '(无任务书摘要)'} ` +
    `（${task.tag ?? 'notag'} · ${task.status}` +
    `${task.durationMs !== null && task.durationMs !== undefined ? ` · 耗时 ${Math.round(task.durationMs / 1000)}s` : ''}` +
    `${task.errorText ? ` · ${task.errorText.slice(0, 200)}` : ''}）task=${task.id}`;
  return {
    taskId: task.id,
    tag: task.tag ?? '',
    status: task.status,
    exitCode: task.status === 'failed' ? 1 : null,
    durationMs: task.durationMs ?? null,
    logFile: '',
    summary,
  };
}

function sanitizeFileStem(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function pendingDir(deps: AlertDeps): string {
  return join(deps.dataDir, PENDING_ALERTS_DIRNAME);
}

function spoolPathFor(deps: AlertDeps, payload: NotifyPayload): string {
  const ts = (deps.now ?? Date.now)();
  const stem = sanitizeFileStem(`${ts}-${payload.taskId ?? 'unknown'}-${payload.status ?? 'unknown'}`);
  return join(pendingDir(deps), `${stem}.json`);
}

/** 落盘待补发（<dataDir>/pending-alerts/<ts>-<taskId>-<status>.json） */
export function spoolPendingAlert(deps: AlertDeps, payload: NotifyPayload, extra: Record<string, unknown> = {}): string {
  const dir = pendingDir(deps);
  mkdirSync(dir, { recursive: true });
  const path = spoolPathFor(deps, payload);
  writeFileSync(path, `${JSON.stringify({ spooledAt: (deps.now ?? Date.now)(), payload, ...extra }, null, 2)}\n`, 'utf8');
  return path;
}

/** task → 是否可结算（终态）守卫：非终态不告警（避免 running 误报） */
function isSettledFailure(task: { status: TaskStatus }): boolean {
  return isTerminalTaskStatus(task.status) && isAlertWorthyStatus(task.status);
}

/**
 * 失败告警派发（timeout/error/killed 必推）：
 * claim → send（重试 maxRetries 次）→ 成功保留 claim；失败释放 claim + 落盘待补发。
 * notifyCommand 未配置 → skipped='no-command'（不落盘：补发同样 no-op，避免无限积压）。
 */
export async function dispatchTaskAlert(
  task: Parameters<typeof buildAlertPayload>[0],
  deps: AlertDeps,
): Promise<DispatchAlertResult> {
  const base: DispatchAlertResult = { alerted: false, delivered: false, attempts: 0, spooled: false, spoolPath: null, skipped: null, note: '', lastResult: null };
  if (!isSettledFailure(task)) {
    return { ...base, skipped: 'not-worthy', note: `状态 ${task.status} 非失败终态——不告警（失败必推口径：failed/timeout/lost）` };
  }
  const payload = buildAlertPayload(task);
  const send = deps.send ?? ((p: NotifyPayload) => runNotify({ command: undefined, payload: p }));
  const maxRetries = deps.maxRetries ?? DEFAULT_ALERT_MAX_RETRIES;
  const backoffMs = deps.backoffMs ?? DEFAULT_ALERT_BACKOFF_MS;
  const sleep = deps.sleep ?? defaultSleep;
  const claimFile = deps.claimFile ?? join(deps.dataDir, 'alerts.claim');
  const claimKey = `alert:${payload.taskId}:${payload.status}`;

  if (!checkOrCreate(claimFile, claimKey, { now: deps.now?.(), meta: { taskId: payload.taskId, status: payload.status } })) {
    return { ...base, skipped: 'dedup', note: '告警已由其他代际/进程派发（claim-then-send 幂等防重）' };
  }

  let last: NotifyResult | null = null;
  const totalAttempts = 1 + Math.max(0, maxRetries);
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    let result: NotifyResult;
    try {
      result = await send(payload);
    } catch (err) {
      result = { requested: true, delivered: false, noop: false, note: `发送通道异常：${err instanceof Error ? err.message : String(err)}`, exitCode: null, durationMs: null, stdoutTail: '', stderrTail: '' };
    }
    last = result;
    if (result.noop) {
      // 未配置命令：不重试不落盘（补发通道同样 no-op），释放认领避免占位
      releaseClaim(claimFile, claimKey);
      return { ...base, alerted: false, delivered: false, attempts: attempt, skipped: 'no-command', note: result.note, lastResult: result };
    }
    if (result.delivered) {
      return { ...base, alerted: true, delivered: true, attempts: attempt, note: result.note, lastResult: result };
    }
    if (attempt < totalAttempts) await sleep(backoffMs);
  }

  // 重试额度用尽：释放认领（补发需要重新发送）→ 落盘待补发
  releaseClaim(claimFile, claimKey);
  const spoolPath = spoolPendingAlert(deps, payload, { attempts: totalAttempts, lastNote: last?.note ?? '' });
  return {
    ...base,
    alerted: true,
    delivered: false,
    attempts: totalAttempts,
    spooled: true,
    spoolPath,
    note: `送达失败已重试 ${totalAttempts} 次，落盘待补发：${spoolPath}`,
    lastResult: last,
  };
}

/** 成功完成通知（耗时 ≥ 阈值才推；耗时未知 = 不推，防噪音） */
export async function dispatchSuccessNotify(
  task: { id: string; tag?: string | null; title?: string | null; status: TaskStatus; durationMs?: number | null },
  deps: AlertDeps,
): Promise<DispatchSuccessResult> {
  const threshold = deps.successNotifyMinDurationMs ?? DEFAULT_SUCCESS_NOTIFY_MIN_DURATION_MS;
  const base: DispatchSuccessResult = { notified: false, delivered: false, skipped: null, note: '', lastResult: null };
  if (task.status !== 'success') {
    return { ...base, skipped: 'not-success', note: `状态 ${task.status} 非成功——不走成功通知` };
  }
  if (task.durationMs === null || task.durationMs === undefined || task.durationMs < threshold) {
    return { ...base, skipped: 'threshold', note: `耗时 ${String(task.durationMs)}ms < 阈值 ${threshold}ms——短任务不推完成通知（01 §1.4 降噪）` };
  }
  const payload = buildAlertPayload({ ...task, status: 'success' });
  const send = deps.send ?? ((p: NotifyPayload) => runNotify({ command: undefined, payload: p }));
  const claimFile = deps.claimFile ?? join(deps.dataDir, 'alerts.claim');
  const claimKey = `success-notify:${task.id}`;
  if (!checkOrCreate(claimFile, claimKey, { now: deps.now?.(), meta: { taskId: task.id } })) {
    return { ...base, skipped: 'dedup', note: '成功通知已派发（claim-then-send 防重）' };
  }
  let result: NotifyResult;
  try {
    result = await send(payload);
  } catch (err) {
    result = { requested: true, delivered: false, noop: false, note: `发送通道异常：${err instanceof Error ? err.message : String(err)}`, exitCode: null, durationMs: null, stdoutTail: '', stderrTail: '' };
  }
  if (result.noop) {
    releaseClaim(claimFile, claimKey);
    return { ...base, skipped: 'no-command', note: result.note, lastResult: result };
  }
  return {
    notified: result.delivered,
    delivered: result.delivered,
    skipped: null,
    note: result.note,
    lastResult: result,
  };
}

export interface ReplayResult {
  replayed: number;
  deleted: number;
  remaining: number;
  notes: string[];
}

/**
 * 待补发告警重放（读取 <dataDir>/pending-alerts/*.json 逐个补发，成功即删除）。
 * 供定时器（P0-4）与手动调用；目录缺失 = 无待补发（0 条）。
 */
export async function replayPendingAlerts(deps: AlertDeps): Promise<ReplayResult> {
  const dir = pendingDir(deps);
  const result: ReplayResult = { replayed: 0, deleted: 0, remaining: 0, notes: [] };
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return result; // 目录不存在 = 无待补发
  }
  const send = deps.send ?? ((p: NotifyPayload) => runNotify({ command: undefined, payload: p }));
  for (const file of files) {
    const path = join(dir, file);
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as { payload?: NotifyPayload };
      if (record.payload === undefined || typeof record.payload !== 'object') {
        result.notes.push(`${file}: payload 缺失——跳过（保留原文件）`);
        continue;
      }
      const notify = await send(record.payload);
      if (notify.delivered) {
        rmSync(path, { force: true });
        result.replayed += 1;
        result.deleted += 1;
      } else if (notify.noop) {
        result.notes.push(`${file}: notifyCommand 未配置——保留待补发`);
        result.remaining += 1;
      } else {
        result.notes.push(`${file}: 补发失败（${notify.note}）——保留待补发`);
        result.remaining += 1;
      }
    } catch (err) {
      result.notes.push(`${file}: 读取/补发异常（${err instanceof Error ? err.message : String(err)}）——保留待补发`);
      result.remaining += 1;
    }
  }
  return result;
}

/** TaskRecord 便捷入口：终态结算后判断走告警还是成功通知 */
export function routeSettlementNotify(record: TaskRecord): 'alert' | 'success-notify' | null {
  if (record.status === 'success') return 'success-notify';
  if (isAlertWorthyStatus(record.status)) return 'alert';
  return null;
}
