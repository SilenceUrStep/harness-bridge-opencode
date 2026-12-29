/**
 * hooks/turn-prepare.ts — agent_turn_prepare 回合任务清单注入（01 §1.6；P0-3 任务书 §2）。
 *
 * - 注入当前 running/pending-confirm 清单（任务 id/标签/状态/已耗时）
 * - 无任务零注入（undefined，零 token 开销）
 * - 2s 超时保护：数据装载超时放弃注入，不拖慢回合（race 兜底，超时毫秒可注入）
 * - 注入文本 ≤15 行（超出折叠）
 * - fail-open：任何异常返回 undefined，绝不阻断回合开始
 *
 * 依赖规则：hooks/ 只依赖 core/ 与本目录（台账经 core/ledger）。
 */

import type { TaskStatus } from '../core/types.js';
import type { Ledger } from '../core/ledger.js';

export const TURN_PREPARE_DEFAULT_TIMEOUT_MS = 2_000;
/** 注入文本行数上限（01 §1.6 / 任务书：≤15 行） */
export const TURN_PREPARE_MAX_LINES = 15;

export interface TurnPrepareTaskView {
  id: string;
  tag: string | null;
  status: TaskStatus;
  startedAt: number | null;
}

export interface TurnPrepareDeps {
  /** 数据装载（默认由 ledger 派生；可注入便于离线单测与超时模拟） */
  loadTasks: () => Promise<TurnPrepareTaskView[]> | TurnPrepareTaskView[];
  /** 超时保护毫秒（默认 2000） */
  timeoutMs?: number;
  /** 注入文本行数上限（默认 15） */
  maxLines?: number;
  now?: () => number;
}

export type TurnPrepareHookHandler = (
  event: unknown,
  ctx: unknown,
) => Promise<{ appendContext?: string } | undefined>;

/** 已耗时格式化（<1m / Xm / XhYm） */
export function formatElapsedShort(ms: number): string {
  const safe = Math.max(0, ms);
  const minutes = Math.floor(safe / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

export function formatTurnTaskLine(task: TurnPrepareTaskView, now: number): string {
  const tag = task.tag ?? 'notag';
  const elapsed = task.startedAt !== null ? ` · 已 ${formatElapsedShort(now - task.startedAt)}` : '';
  return `- ${task.id}（${tag} · ${task.status}${elapsed}）`;
}

/**
 * 生成注入文本；无任务返回 null（零注入）。
 * 行数预算 ≤ maxLines：表头 1 行 + 任务行 + 折叠行 + 尾注 1 行。
 */
export function formatTurnInjection(
  tasks: readonly TurnPrepareTaskView[],
  now: number,
  maxLines: number = TURN_PREPARE_MAX_LINES,
): string | null {
  if (tasks.length === 0) return null;

  const budgetForTasks = Math.max(1, maxLines - 2); // 表头 + 尾注
  const folded = tasks.length > budgetForTasks;
  const shown = folded ? tasks.slice(0, budgetForTasks - 1) : tasks; // 折叠时给「…等」留 1 行

  const lines: string[] = [`[harness-bridge-opencode] 当前后台任务 ${tasks.length} 个：`];
  for (const task of shown) lines.push(formatTurnTaskLine(task, now));
  if (folded) lines.push(`- …等共 ${tasks.length} 个`);
  lines.push('（完成情况用 oc_tasks 查询；pending-confirm 任务等待人工批准，本清单仅供你维护任务上下文，不要向用户重复）');
  return lines.join('\n');
}

/**
 * 带超时保护的清单装载 + 文本生成。
 * 装载超时 / 任何异常 → undefined（fail-open，不拖慢回合）。
 */
export async function buildTurnInjection(deps: TurnPrepareDeps): Promise<string | undefined> {
  const timeoutMs = deps.timeoutMs ?? TURN_PREPARE_DEFAULT_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const loaded = await Promise.race([
    // 先微任务化：装载器的同步 throw 归一为 rejected promise（fail-open 接住）
    Promise.resolve()
      .then(() => deps.loadTasks())
      .catch(() => null),
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (loaded === null || !Array.isArray(loaded)) return undefined;
  const text = formatTurnInjection(loaded, now(), deps.maxLines);
  return text === null ? undefined : text;
}

/**
 * 从台账派生清单装载器：running + pending-confirm，按开始时间升序（最老在前）。
 */
export function ledgerTaskLoader(getLedger: () => Ledger): () => TurnPrepareTaskView[] {
  return () => {
    const records = getLedger().listTasks({
      status: ['running', 'pending-confirm'],
      order: 'asc',
    });
    return records.map((rec) => ({
      id: rec.id,
      tag: rec.tag,
      status: rec.status,
      startedAt: rec.startedAt,
    }));
  };
}

/** agent_turn_prepare 钩子处理器（全链路 fail-open，异常不抛出） */
export function createTurnPrepareHook(deps: TurnPrepareDeps): TurnPrepareHookHandler {
  return async (_event, _ctx) => {
    try {
      const text = await buildTurnInjection(deps);
      return text === undefined ? undefined : { appendContext: text };
    } catch {
      return undefined; // fail-open：回合开始绝不因注入失败被阻断
    }
  };
}
