/**
 * observability/stats-summary.ts — dashboard widget 数据源（01 §3 档1；P2）。
 *
 * Gateway RPC 方法（operator.read）：台账统计聚合，供 Control UI 的
 * dashboard widget 经 manifest dashboard.dataBindings 消费（同源原则：
 * UI/状态行/日报全消费 ledger.db 这一份真相，不出第二真相源）。
 *
 * 依赖规则：observability/ 只依赖 core/ 与本目录。
 */

import type { Ledger } from '../core/ledger.js';
import type { TaskRecord } from '../core/types.js';

/** widget 统计口径（今日 0 点起的本地时区日） */
export interface WidgetStats {
  /** 统计日（YYYY-MM-DD 本地时区） */
  date: string;
  /** 今日任务总数 */
  total: number;
  success: number;
  failed: number;
  timeout: number;
  lost: number;
  running: number;
  pendingConfirm: number;
  /** 管理域写操作数（source=mgmt） */
  managementOps: number;
  /** 成功率（0-1；total=0 为 null） */
  successRate: number | null;
  generatedAt: number;
}

function localDateStart(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dateKeyOf(now: number): string {
  const d = new Date(now);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function buildWidgetStats(ledger: Ledger, now: number): WidgetStats {
  const start = localDateStart(now);
  const all: TaskRecord[] = [];
  for (const status of ['running', 'pending-confirm', 'success', 'failed', 'timeout', 'lost'] as const) {
    for (const rec of ledger.listTasks({ status, limit: 1000 })) all.push(rec);
  }
  const today = all.filter((r) => r.startedAt !== null && r.startedAt >= start);
  const count = (status: string): number => today.filter((r) => r.status === status).length;
  const terminal = today.filter((r) =>
    r.status === 'success' || r.status === 'failed' || r.status === 'timeout' || r.status === 'lost',
  );
  const success = count('success');
  return {
    date: dateKeyOf(now),
    total: today.length,
    success,
    failed: count('failed'),
    timeout: count('timeout'),
    lost: count('lost'),
    running: count('running'),
    pendingConfirm: count('pending-confirm'),
    managementOps: today.filter((r) => r.source === 'mgmt').length,
    successRate: terminal.length > 0 ? success / terminal.length : null,
    generatedAt: now,
  };
}

