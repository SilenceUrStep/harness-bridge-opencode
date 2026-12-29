/**
 * tools/oc-run.ts — oc_run 派单工具（01 §1.1 标签驱动派单；P0-3 任务书 §1）。
 *
 * 流程：tag-resolver 三级合并 → confirm-gate（required → pending-confirm 任务并落台账）
 * → acp-spawn 组装 spawn 计划（thinShell，宿主执行）→ 台账落 running 记录 → 返回 {spawnPlan, taskId}。
 *
 * - 同任务重叠防御接 runner/retry 的 OverlapGuard（RunningIndex）：
 *   同 tag+指纹 running 中 → 拒绝并提示（01 §1.1「轻量防御」）
 * - 未知标签显性报错并列出可用标签（不静默兜底）；cwd 兜底在结果中标注（01 §1.1）
 * - 参数快照与指纹进台账 meta（不存任务书全文敏感段，03 §6.2——只存摘要与指纹）
 *
 * 依赖规则：tools/ → core/ + runner/（不触 opencode/；派单由宿主执行 spawn 计划）。
 */

import { Type, type Static } from '@sinclair/typebox';
import { UnknownTagError } from '../core/tag-resolver.js';
import { mergeDispatchParams } from '../core/tag-resolver.js';
import type { ExplicitDispatchParams } from '../core/types.js';
import { LedgerError, type Ledger } from '../core/ledger.js';
import { SpawnPlanError, buildAcpSpawnPlan, type AcpSpawnPlan } from '../runner/acp-spawn.js';
import { fingerprintTaskText } from '../runner/retry.js';
import type { OcToolDeps } from './types.js';

export const OC_RUN_TOOL_NAME = 'oc_run';

export const ocRunParameters = Type.Object({
  task: Type.String({ description: '任务书全文（交给 opencode 执行的指令）' }),
  tag: Type.Optional(Type.String({ description: '标签名（tags.yaml 登记表）；省略 = 仅用全局默认' })),
  cwd: Type.Optional(Type.String({ description: '显式工作目录（优先级最高，覆盖标签 cwd）' })),
  agent: Type.Optional(Type.String({ description: '执行人格（优先级最高，覆盖标签 agent）' })),
  timeoutMs: Type.Optional(Type.Number({ description: '超时毫秒（优先级最高，覆盖标签 timeout）' })),
  confirm: Type.Optional(
    Type.Union([Type.Literal('auto'), Type.Literal('required')], {
      description: '确认档（优先级最高，覆盖标签 confirm）',
    }),
  ),
});

export type OcRunParams = Static<typeof ocRunParameters>;

/** 任务书摘要（单行截断，进台账 title；全文不落台账 meta，03 §6.2） */
export function taskTitleSnippet(taskText: string, maxLen = 120): string {
  const oneLine = taskText.trim().replace(/\s+/g, ' ');
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

export interface OcRunResult {
  taskId: string;
  status: 'running' | 'pending-confirm';
  tag: string;
  cwd: string;
  /** true = cwd 由 globalWorkspace 兜底（01 §1.1 结果标注「兜底目录」） */
  cwdFallback: boolean;
  timeoutMs: number;
  spawnPlan: AcpSpawnPlan | null;
  /** 宿主执行指引（thinShell：按 spawnPlan 原样执行官方 sessions_spawn） */
  instruction: string | null;
  notes: string[];
  /** pending-confirm 时的挂起请求（批准链路用） */
  confirmRequest?: {
    reason: 'tag-policy' | 'destructive';
    message: string;
    requestedAt: number;
  };
}

export class OcRunInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcRunInputError';
  }
}

function pickExplicit(params: OcRunParams): ExplicitDispatchParams {
  const explicit: ExplicitDispatchParams = {};
  if (params.cwd !== undefined) explicit.cwd = params.cwd;
  if (params.timeoutMs !== undefined) explicit.timeoutMs = params.timeoutMs;
  if (params.agent !== undefined) explicit.agent = params.agent;
  if (params.confirm !== undefined) explicit.confirm = params.confirm;
  return explicit;
}

/**
 * oc_run 主流程（纯编排，依赖经 runtime 注入；单测 mock runtime 断言参数流）。
 * 返回值恒为对象：已知失败（空任务书/未知标签/重叠/确认档/计划组装/台账）显性 error 返回。
 */
export async function ocRunExecute(
  deps: OcToolDeps,
  params: OcRunParams,
  config: unknown,
): Promise<OcRunResult | { error: string; availableTags?: string[]; existingTaskId?: string }> {
  const rt = deps.runtime(config);
  const now = rt.now();
  const text = typeof params.task === 'string' ? params.task.trim() : '';
  if (text === '') {
    return { error: '任务书文本为空——拒绝派空任务（fail-loud）' };
  }

  // ---- 1. tag-resolver 三级合并（显式参数 > 标签默认 > 全局默认） ----
  let resolved;
  try {
    const tagName = typeof params.tag === 'string' ? params.tag.trim() : '';
    resolved =
      tagName !== ''
        ? rt.tagResolver.resolve(tagName, pickExplicit(params))
        : mergeDispatchParams(pickExplicit(params), null, rt.dispatchDefaults);
  } catch (err) {
    if (err instanceof UnknownTagError) {
      return { error: err.message, availableTags: [...err.available] };
    }
    throw err;
  }

  const fingerprint = fingerprintTaskText(text);

  // ---- 2. 同任务重叠防御（runner/retry OverlapGuard，01 §1.1） ----
  const overlap = rt.overlapGuard.admit({ tag: resolved.tag, taskText: text });
  if (!overlap.allowed) {
    return {
      error: overlap.message ?? '同任务重叠派单已拒绝',
      existingTaskId: overlap.existingTaskId ?? undefined,
    };
  }

  const metaSnapshot = {
    paramsSnapshot: {
      task: taskTitleSnippet(text),
      tag: params.tag ?? null,
      cwd: params.cwd ?? null,
      agent: params.agent ?? null,
      timeoutMs: params.timeoutMs ?? null,
      confirm: params.confirm ?? null,
    },
    resolved: {
      tag: resolved.tag,
      cwd: resolved.cwd,
      timeoutMs: resolved.timeoutMs,
      model: resolved.model,
      agent: resolved.agent,
      confirm: resolved.confirm,
      fallbackCwd: resolved.fallbackCwd,
    },
    fingerprint,
    timeoutMs: resolved.timeoutMs,
  };

  // ---- 3. 确认档闸门（required → pending-confirm 任务并落台账） ----
  const decision = rt.confirmGate.evaluate({
    tag: resolved.tag,
    confirm: resolved.confirm,
  });
  if (decision.action === 'pending-confirm') {
    const request = decision.request;
    const rec = rt.ledger.insertTask({
      tag: resolved.tag === '' ? null : resolved.tag,
      agent: resolved.agent,
      cwd: resolved.cwd,
      model: resolved.model,
      title: taskTitleSnippet(text),
      status: 'pending-confirm',
      source: 'acp',
      meta: { ...metaSnapshot, confirmReason: request.reason, requestedAt: request.requestedAt },
    });
    rt.ledger.appendEvent(rec.id, 'confirm', {
      reason: request.reason,
      message: request.message,
      requestedAt: request.requestedAt,
    });
    rt.overlapGuard.release(resolved.tag, text); // pending-confirm 不占 running 指纹位
    return {
      taskId: rec.id,
      status: 'pending-confirm' as const,
      tag: resolved.tag,
      cwd: resolved.cwd,
      cwdFallback: resolved.fallbackCwd,
      timeoutMs: resolved.timeoutMs,
      spawnPlan: null,
      instruction: null,
      notes: [
        request.message,
        '任务已挂起（pending-confirm）：人工批准后恢复派发，批准前不执行',
      ],
      confirmRequest: {
        reason: request.reason,
        message: request.message,
        requestedAt: request.requestedAt,
      },
    };
  }

  // ---- 4. acp-spawn 组装 spawn 计划（thinShell：宿主执行，插件不代跑） ----
  let plan: AcpSpawnPlan;
  try {
    plan = buildAcpSpawnPlan(resolved, text);
  } catch (err) {
    if (err instanceof SpawnPlanError) {
      rt.overlapGuard.release(resolved.tag, text);
      return { error: err.message };
    }
    rt.overlapGuard.release(resolved.tag, text);
    throw err;
  }

  // ---- 5. 台账落 running 记录 + spawned 事件 ----
  let rec: ReturnType<Ledger['insertTask']>;
  try {
    rec = rt.ledger.insertTask({
      tag: resolved.tag === '' ? null : resolved.tag,
      agent: resolved.agent,
      cwd: resolved.cwd,
      model: resolved.model,
      title: taskTitleSnippet(text),
      status: 'running',
      source: 'acp',
      startedAt: now,
      meta: { ...metaSnapshot, label: plan.label },
    });
    // Workboard 落卡（fail-open；投影实现方自兜错，异常不冒泡到工具层）
    try {
      deps.onTaskCreated?.({ id: rec.id, title: rec.title ?? rec.id, tag: resolved.tag }, rt.ledger);
    } catch {
      // 投影回调异常不阻断派单
    }
    rt.ledger.appendEvent(rec.id, 'spawned', {
      label: plan.label,
      cwd: plan.cwd,
      agentId: plan.agentId,
      runTimeoutSeconds: plan.runTimeoutSeconds,
      fingerprint,
      fallbackCwd: resolved.fallbackCwd,
    });
  } catch (err) {
    if (err instanceof LedgerError) {
      rt.overlapGuard.release(resolved.tag, text);
      return { error: `台账写入失败：${err.message}` };
    }
    rt.overlapGuard.release(resolved.tag, text);
    throw err;
  }

  // ---- 6. 回填指纹位 → 返回 {spawnPlan, taskId} ----
  rt.overlapGuard.bindTaskId(resolved.tag, text, rec.id);

  const notes: string[] = [];
  if (resolved.fallbackCwd) {
    notes.push(`cwd 未显式指定且标签未配置——使用 globalWorkspace 兜底目录（01 §1.1）：${resolved.cwd}`);
  }
  notes.push('按 spawnPlan 立即执行官方 sessions_spawn（runtime=acp），台账由 lifecycle 流与钩子采集');

  return {
    taskId: rec.id,
    status: 'running',
    tag: resolved.tag,
    cwd: resolved.cwd,
    cwdFallback: resolved.fallbackCwd,
    timeoutMs: resolved.timeoutMs,
    spawnPlan: plan,
    instruction:
      `两步执行：① sessions_spawn(runtime="acp", agentId=${plan.agentId ?? '(默认)'}, ` +
      `cwd="${plan.cwd}", label="${plan.label}")，任务书全文 = spawnPlan.taskText；` +
      `② 拿到回执后立即调 oc_tasks({bind: {taskId: "${rec.id}", runId: <回执runId>, sessionKey: <回执childSessionKey>}}) 绑定回执（终态结算依赖）`,
    notes,
  };
}

export function ocRunExecutor(deps: OcToolDeps) {
  return (params: OcRunParams, config: unknown) => ocRunExecute(deps, params, config);
}
