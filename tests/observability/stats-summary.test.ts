/**
 * tests/observability/stats-summary.test.ts — widget 统计聚合离线单测（01 §3 档1）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildWidgetStats } from '../../src/observability/stats-summary.js';
import { makeTestRuntime, type TestRuntime } from '../tools/helpers.js';

let env: TestRuntime;
let clock: number;

beforeEach(() => {
  // 2026-12-29 12:00 本地时区锚点
  clock = new Date(2026, 11, 29, 12, 0, 0, 0).getTime();
  env = makeTestRuntime({ now: () => clock });
});
afterEach(() => {
  env.ledger.close();
});

function insert(status: 'success' | 'failed' | 'running' | 'pending-confirm', startedAt: number, source: string): void {
  env.ledger.insertTask({ tag: '', title: 't', status: 'running', source, startedAt, meta: {} });
  const rec = env.ledger.listTasks({ status: 'running', limit: 1000 }).at(-1)!;
  env.ledger.updateTaskStatus(rec.id, status, {});
}

describe('buildWidgetStats（今日口径）', () => {
  it('今日 0 点起聚合；昨日任务不计入；成功率=成功/终态', () => {
    const todayStart = new Date(2026, 11, 29, 0, 0, 0, 0).getTime();
    insert('success', todayStart + 3_600_000, 'acp');
    insert('success', todayStart + 4_000_000, 'acp');
    insert('failed', todayStart + 5_000_000, 'acp');
    insert('running', todayStart + 6_000_000, 'acp');
    insert('pending-confirm', todayStart + 7_000_000, 'mgmt');
    insert('success', todayStart - 1_000, 'acp'); // 昨日尾部，不计入

    const stats = buildWidgetStats(env.ledger, clock);
    expect(stats.date).toBe('2026-12-29');
    expect(stats.total).toBe(5);
    expect(stats.success).toBe(2);
    expect(stats.failed).toBe(1);
    expect(stats.running).toBe(1);
    expect(stats.pendingConfirm).toBe(1);
    expect(stats.managementOps).toBe(1);
    expect(stats.successRate).toBeCloseTo(2 / 3);
  });

  it('空台账：total=0、successRate=null（不除零）', () => {
    const stats = buildWidgetStats(env.ledger, clock);
    expect(stats.total).toBe(0);
    expect(stats.successRate).toBeNull();
  });
});
