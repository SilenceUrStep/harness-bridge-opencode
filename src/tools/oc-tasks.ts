/**
 * tools/oc-tasks.ts — oc_tasks 台账查询工具（01 §1.2；P0-3 任务书 §1）。
 *
 * 三种模式（互斥，taskId 优先）：
 * - 单任务详情：{taskId} → 任务记录 + 参数快照（meta）+ 事件流
 * - mailbox 消费：{mailbox: true} → takeMessages（pull-only，取回即打消费标记，跨重启持久）
 * - 清单查询：{status?, tag?, source?, since?, limit?}（默认 50，上限 1000）+ 摘要行
 *
 * 依赖规则：tools/ → core/（ledger 纯同步 API），不经 runner、不触网络。
 */

import { Type, type Static } from '@sinclair/typebox';
import {
  MESSAGE_KINDS,
  TASK_SOURCES,
  TASK_STATUSES,
  isMessageKind,
  isTaskSource,
  isTaskStatus,
  type MessageRecord,
  type TaskEvent,
  type TaskRecord,
} from '../core/types.js';
import { MESSAGE_STORE_CAP, type Ledger } from '../core/ledger.js';
import type { OcToolDeps } from './types.js';

export const OC_TASKS_TOOL_NAME = 'oc_tasks';

export const ocTasksParameters = Type.Object({
  taskId: Type.Optional(Type.String({ description: '精确查询单个任务（返回记录/参数快照/事件流）' })),
  bind: Type.Optional(
    Type.Object({
      taskId: Type.String({ description: '回执绑定：要绑定的台账任务 id（oc_run 返回的 taskId）' }),
      runId: Type.Optional(Type.String({ description: '回执绑定：sessions_spawn 回执的 runId' })),
      sessionKey: Type.Optional(Type.String({ description: '回执绑定：sessions_spawn 回执的 childSessionKey（lifecycle 流结算按此匹配）' })),
    }),
  ),
  status: Type.Optional(Type.String({ description: `按状态过滤: ${TASK_STATUSES.join('/')}` })),
  tag: Type.Optional(Type.String({ description: '按标签过滤' })),
  source: Type.Optional(Type.String({ description: `按来源过滤: ${TASK_SOURCES.join('/')}` })),
  since: Type.Optional(
    Type.Union([Type.String(), Type.Number()], {
      description: '时间窗起点（ISO 时间或 epoch 毫秒，含边界）',
    }),
  ),
  limit: Type.Optional(Type.Number({ description: '返回条数上限（默认 50，上限 1000）' })),
  mailbox: Type.Optional(
    Type.Boolean({ description: 'mailbox 消费模式：取回未消费消息（pull-only，取回即消费）' }),
  ),
});

export type OcTasksParams = Static<typeof ocTasksParameters>;

export const OC_TASKS_DEFAULT_LIMIT = 50;
export const OC_TASKS_MAX_LIMIT = 1000;

/** limit 解析：默认 50、上限 1000、非法值（非有限数字 / <1）回落默认 */
export function resolveTasksLimit(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
    ? Math.min(Math.floor(raw), OC_TASKS_MAX_LIMIT)
    : OC_TASKS_DEFAULT_LIMIT;
}

/** since 解析：epoch 毫秒数字或 ISO 字符串；不可解析显性报错（fail-loud，不静默丢过滤条件） */
export function parseSince(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw new Error(`since 不可解析：${String(value)}（支持 epoch 毫秒或 ISO 时间）`);
}

/** bind 模式：把 sessions_spawn 回执（runId/childSessionKey）回写 running 任务（幂等，终态任务拒绝绑定） */
export interface OcTaskBindResult {
  bound: string;
  sessionId: string | null;
  meta: Record<string, unknown>;
}

export function bindTaskReceipt(
  ledger: Ledger,
  params: { taskId: string; runId?: string; sessionKey?: string },
  now: number,
): OcTaskBindResult | { error: string } {
  const taskId = params.taskId.trim();
  const runId = params.runId?.trim() || undefined;
  const sessionKey = params.sessionKey?.trim() || undefined;
  if (!runId && !sessionKey) {
    return { error: 'bind 至少提供 runId 或 sessionKey 之一（来自 sessions_spawn 回执）' };
  }
  const rec = ledger.getTask(taskId);
  if (rec === null) {
    return { error: `任务不存在: ${taskId}（bind 前置条件 = oc_run 已落卡）` };
  }
  if (rec.status !== 'running') {
    return { error: `任务已终态（${rec.status}），拒绝绑定回执（幂等保护）` };
  }
  const metaPatch: Record<string, unknown> = {};
  if (runId !== undefined && typeof rec.meta?.['runId'] !== 'string') metaPatch['runId'] = runId;
  if (sessionKey !== undefined) metaPatch['sessionKey'] = sessionKey;
  const result = ledger.updateTaskStatus(rec.id, 'running', {
    sessionId: rec.sessionId ?? sessionKey ?? null,
    meta: metaPatch,
  });
  if (!result.applied) {
    return { error: `回执绑定失败：${result.reason}` };
  }
  ledger.appendEvent(rec.id, 'spawned', {
    hook: 'oc_tasks.bind',
    runId: runId ?? null,
    childSessionKey: sessionKey ?? null,
    boundAt: now,
  });
  return { bound: rec.id, sessionId: result.record?.sessionId ?? rec.sessionId ?? null, meta: metaPatch };
}

export function formatTaskSummaryLine(rec: TaskRecord, now: number): string {
  const elapsed =
    rec.startedAt !== null
      ? formatElapsed(now - rec.startedAt)
      : '未计时';
  const duration = rec.durationMs !== null && rec.status !== 'running' ? ` · 耗时 ${formatElapsed(rec.durationMs)}` : '';
  const tag = rec.tag ?? 'notag';
  return `${rec.id} ｜ ${tag} ｜ ${rec.status} ｜ 已 ${elapsed}${duration}`;
}

export function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  const minutes = Math.floor(safe / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

export interface OcTaskDetail {
  task: TaskRecord;
  paramsSnapshot: Record<string, unknown> | null;
  events: TaskEvent[];
  eventCount: number;
}

/** 单任务详情：记录 + 参数快照（meta）+ 事件流 */
export function buildTaskDetail(ledger: Ledger, taskId: string, now: number): OcTaskDetail | { error: string } {
  const task = ledger.getTask(taskId);
  if (task === null) {
    return { error: `任务不存在: ${taskId}（用清单模式按状态/标签排查）` };
  }
  const events = ledger.listEvents(taskId);
  return {
    task,
    paramsSnapshot: task.meta,
    events,
    eventCount: events.length,
  };
}

export interface OcTasksListResult {
  mode: 'list';
  total: number;
  returned: number;
  limit: number;
  tasks: TaskRecord[];
  lines: string[];
  text: string;
}

export interface OcTasksMailboxResult {
  mode: 'mailbox';
  count: number;
  messages: Array<MessageRecord & { kind: (typeof MESSAGE_KINDS)[number] }>;
  note: string;
}

export function buildTasksList(ledger: Ledger, filter: OcTasksParams, now: number): OcTasksListResult {
  const limit = resolveTasksLimit(filter.limit);
  const since = parseSince(filter.since);
  const recs = ledger.listTasks({
    status: filter.status !== undefined ? (filter.status as TaskRecord['status']) : undefined,
    tag: filter.tag,
    source: filter.source !== undefined ? (filter.source as TaskRecord['source']) : undefined,
    since: since ?? undefined,
    limit,
  });
  const lines = recs.map((rec) => formatTaskSummaryLine(rec, now));
  return {
    mode: 'list',
    total: recs.length,
    returned: recs.length,
    limit,
    tasks: recs,
    lines,
    text: lines.length > 0 ? lines.join('\n') : '（无匹配任务）',
  };
}

/** mailbox 消费（pull-only）：takeMessages 事务内打消费标记，再取即空 */
export function takeMailboxMessages(ledger: Ledger, limit?: number): OcTasksMailboxResult {
  const messages = ledger.takeMessages({ limit: limit ?? MESSAGE_STORE_CAP });
  const valid = messages.filter((m) => isMessageKind(m.kind)) as Array<MessageRecord & { kind: (typeof MESSAGE_KINDS)[number] }>;
  return {
    mode: 'mailbox',
    count: valid.length,
    messages: valid,
    note: `已消费 ${valid.length} 条（pull-only：消费标记已落库，再取即空）`,
  };
}

/**
 * oc_tasks 主流程：taskId 详情 > mailbox 消费 > 清单查询。
 * 状态/来源枚举越界显性报错（fail-loud，不静默吞过滤条件）。
 */
export async function ocTasksExecute(
  deps: OcToolDeps,
  params: OcTasksParams,
  config: unknown,
): Promise<OcTaskDetail | OcTasksListResult | OcTasksMailboxResult | OcTaskBindResult | { error: string }> {
  const rt = deps.runtime(config);
  const now = rt.now();

  if (params.bind != null && params.bind.taskId != null && params.bind.taskId.trim() !== '') {
    try {
      return bindTaskReceipt(rt.ledger, params.bind, now);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (typeof params.taskId === 'string' && params.taskId.trim() !== '') {
    return buildTaskDetail(rt.ledger, params.taskId.trim(), now);
  }
  if (params.mailbox === true) {
    return takeMailboxMessages(rt.ledger, resolveTasksLimit(params.limit));
  }
  if (params.status !== undefined && !isTaskStatus(params.status)) {
    return { error: `非法状态过滤 "${params.status}"（允许: ${TASK_STATUSES.join('/')}）` };
  }
  if (params.source !== undefined && !isTaskSource(params.source)) {
    return { error: `非法来源过滤 "${params.source}"（允许: ${TASK_SOURCES.join('/')}）` };
  }
  try {
    return buildTasksList(rt.ledger, params, now);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function ocTasksExecutor(deps: OcToolDeps) {
  return (params: OcTasksParams, config: unknown) => ocTasksExecute(deps, params, config);
}
