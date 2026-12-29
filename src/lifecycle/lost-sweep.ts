/**
 * lifecycle/lost-sweep.ts — running 残留僵尸清扫（01 §1.2 僵尸清扫；P0-3 任务书 §4）。
 *
 * 三路终态结算的兜底路（03 §2.2）：① lifecycle 流（主）② subagent_ended 钩子（辅）
 * ③ 本模块定时/手动兜底。扫描台账 running 记录：
 * - pid 消失（仅 exec/headless 兜底来源有 pid）→ 标 lost 附原因
 * - 超时未结算（startedAt + timeoutMs 已过，钩子与 lifecycle 流均未回传）→ 标 lost 附原因
 *
 * - 终态幂等：core/ledger.updateTaskStatus 先到先得，后到的清扫自动跳过（terminal-settled）
 * - 顺带 WAL checkpoint（03 §4.2：lost-sweep 顺带执行，防 WAL 膨胀/查询漏数据）
 * - 导出 sweepOnce() 供定时与手动调用；定时器挂载留 P0-4
 *
 * 依赖规则：lifecycle/ → core/（台账纯同步 API），不触网络。
 */

import type { Ledger } from '../core/ledger.js';
import type { TaskRecord } from '../core/types.js';

/** 超时未结算判定的兜底超时（meta.timeoutMs 缺失时使用；对齐全局默认 10m） */
export const DEFAULT_SWEEP_TIMEOUT_MS = 600_000;

export type LostSweepKind = 'pid-gone' | 'timeout-unsettled';

export interface LostSweepEntry {
  taskId: string;
  kind: LostSweepKind;
  /** true = 本次清扫写入 lost；false = 终态已先到先得（幂等跳过） */
  applied: boolean;
  reason: string;
}

export interface LostSweepResult {
  checkedAt: number;
  /** 扫到的 running 记录数 */
  checked: number;
  lostCount: number;
  /** 终态竞态跳过数（先到先得） */
  skippedTerminal: number;
  entries: LostSweepEntry[];
}

export interface LostSweepDeps {
  ledger: Ledger;
  now?: () => number;
  /** pid 存活探测注入（默认 process.kill(pid, 0)；离线单测注入假探测） */
  pidAlive?: (pid: number) => boolean;
  /** 超时兜底毫秒（meta.timeoutMs 缺失时使用；默认 600000） */
  defaultTimeoutMs?: number;
}

/** pid 存活探测（EPERM = 存活但无权限，按存活处理——不误杀） */
export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 单条 running 记录的清扫判定（纯函数，可独立单测；非 running 记录不在清扫语义内） */
export function judgeLostCandidate(
  rec: TaskRecord,
  options: { now: number; pidAlive: (pid: number) => boolean; defaultTimeoutMs: number },
): { kind: LostSweepKind; reason: string } | null {
  const { now, pidAlive, defaultTimeoutMs } = options;

  // 只清 running：pending-confirm 未派发（pid 无意义）、终态已结算（先到先得）均不在语义内
  if (rec.status !== 'running') return null;

  // pid 消失：仅 exec/headless 兜底来源（acp 派单宿主执行，无本机 pid 语义）
  if ((rec.source === 'exec' || rec.source === 'headless') && typeof rec.pid === 'number' && !pidAlive(rec.pid)) {
    return {
      kind: 'pid-gone',
      reason: `pid ${rec.pid} 已消失且无退出记录（${rec.source} 来源；可能宿主/网关重启）`,
    };
  }

  // 超时未结算：startedAt + timeoutMs 已过而终态未落（钩子与 lifecycle 流均未回传）
  const timeoutMs =
    rec.meta !== null && typeof rec.meta['timeoutMs'] === 'number'
      ? (rec.meta['timeoutMs'] as number)
      : defaultTimeoutMs;
  if (rec.startedAt !== null && now - rec.startedAt > timeoutMs) {
    return {
      kind: 'timeout-unsettled',
      reason: `超时 ${timeoutMs}ms 未结算（startedAt=${rec.startedAt}；钩子与 lifecycle 流均未回传，兜底标 lost）`,
    };
  }
  return null;
}

/**
 * 单次清扫：扫台账 running 记录，判定命中即标 lost 附原因 + result 事件。
 * 结束顺带 WAL checkpoint（TRUNCATE，防 WAL 膨胀——03 §4.2）。
 */
export function sweepOnce(deps: LostSweepDeps): LostSweepResult {
  const now = deps.now ?? Date.now;
  const pidAlive = deps.pidAlive ?? defaultPidAlive;
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_SWEEP_TIMEOUT_MS;
  const ledger = deps.ledger;
  const checkedAt = now();

  const running = ledger.listTasks({ status: 'running' });
  const entries: LostSweepEntry[] = [];
  let skippedTerminal = 0;

  for (const rec of running) {
    // 管理域（mgmt）卡不走 lost-sweep（P1-1 任务书）：pending-confirm 卡长时间等人
    // 确认是常态，不可被超时清扫误标 lost。当前扫描只取 running 记录（pending-confirm
    // 天然不在其列），此处守卫为显性口径——防未来扫描范围扩展时误伤。
    if (rec.source === 'mgmt' && rec.status === 'pending-confirm') continue;
    const verdict = judgeLostCandidate(rec, { now: checkedAt, pidAlive, defaultTimeoutMs });
    if (verdict === null) continue;
    const result = ledger.updateTaskStatus(rec.id, 'lost', {
      errorText: verdict.reason,
      meta: { lostReason: verdict.kind, sweptAt: checkedAt },
    });
    if (result.applied) {
      try {
        ledger.appendEvent(rec.id, 'result', {
          kind: 'lost-sweep',
          sweepKind: verdict.kind,
          reason: verdict.reason,
        });
      } catch {
        // 事件写入失败不影响 lost 终态（清扫主体已完成）
      }
      entries.push({ taskId: rec.id, kind: verdict.kind, applied: true, reason: verdict.reason });
    } else {
      // 终态竞态：清扫前刚被主通道/钩子结算（先到先得）
      skippedTerminal += 1;
      entries.push({ taskId: rec.id, kind: verdict.kind, applied: false, reason: verdict.reason });
    }
  }

  try {
    ledger.checkpoint(); // 顺带 WAL checkpoint（03 §4.2）
  } catch {
    // checkpoint 失败不影响清扫结果
  }

  return {
    checkedAt,
    checked: running.length,
    lostCount: entries.filter((entry) => entry.applied).length,
    skippedTerminal,
    entries,
  };
}
