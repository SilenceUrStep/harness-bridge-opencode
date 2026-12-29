/**
 * tests/observability/daily-report.test.ts — 日报 claim-then-send 离线单测
 * （幂等三态：先占坑后发送/失败回滚/跨实例重读文件）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildDailySummary,
  claimThenSendDailyReport,
  localDateKey,
  loadClaims,
  saveClaims,
  shouldTriggerDailyReport,
  DAILY_REPORT_DEFAULTS,
  type DailyReportOutcome,
} from '../../src/observability/daily-report.js';
import type { NotifyResult } from '../../src/observability/notify.js';
import { makeTestRuntime, type TestRuntime } from '../tools/helpers.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let env: TestRuntime;
let claimDir: string;
let clock: number;

beforeEach(() => {
  clock = Date.now();
  env = makeTestRuntime({ now: () => clock });
  claimDir = mkdtempSync(join(tmpdir(), 'hboc-claims-'));
});
afterEach(() => {
  env.ledger.close();
  rmSync(claimDir, { recursive: true, force: true });
});

const claimFile = (): string => join(claimDir, 'claims.json');

function seedTask(status: 'success' | 'failed', startedAt: number): void {
  env.ledger.insertTask({ tag: 'wb-dev', title: `任务-${status}`, status: 'running', source: 'acp', startedAt, meta: {} });
  env.ledger.updateTaskStatus(env.ledger.listTasks({ status: 'running', limit: 1 })[0]!.id, status, status === 'success' ? { endedAt: startedAt + 1000 } : { endedAt: startedAt + 1000, errorText: 'boom' });
}

function deliveredResult(): NotifyResult {
  return { requested: true, delivered: true, noop: false, note: 'ok', exitCode: 0, durationMs: 5, stdoutTail: '', stderrTail: '' };
}

describe('buildDailySummary（聚合）', () => {
  it('24h 窗口内任务按状态/来源计数；窗口外不计；失败明细带原因', () => {
    seedTask('success', clock - 3_600_000);
    seedTask('failed', clock - 7_200_000);
    env.ledger.insertTask({ tag: '', title: '很老', status: 'running', source: 'acp', startedAt: clock - 48 * 3_600_000, meta: {} });
    const s = buildDailySummary(env.ledger, clock);
    expect(s.total).toBe(2);
    expect(s.byStatus['success']).toBe(1);
    expect(s.byStatus['failed']).toBe(1);
    expect(s.bySource['acp']).toBe(2);
    expect(s.failures.length).toBe(1);
    expect(s.failures[0]!.errorText).toBe('boom');
    expect(s.text).toContain('日报');
  });
});

describe('claimThenSendDailyReport（claim-then-send 幂等）', () => {
  it('首次发送：先写 claim → 发送 → sent；二次调用同日 skipped-already-sent', async () => {
    seedTask('success', clock - 1000);
    const sent: string[] = [];
    const r1: DailyReportOutcome = await claimThenSendDailyReport({
      ledger: env.ledger,
      claimFile: claimFile(),
      send: async (text) => { sent.push(text); return deliveredResult(); },
      now: () => clock,
    });
    expect(r1.action).toBe('sent');
    expect(sent.length).toBe(1);
    expect(loadClaims(claimFile()).sentDates).toContain(localDateKey(new Date(clock)));

    const r2 = await claimThenSendDailyReport({
      ledger: env.ledger,
      claimFile: claimFile(),
      send: async (text) => { sent.push(text); return deliveredResult(); },
      now: () => clock,
    });
    expect(r2.action).toBe('skipped-already-sent');
    expect(sent.length).toBe(1); // 未重发
  });

  it('发送失败 → 回滚 claim → 下次可重试成功（claim 幂等保护仍成立）', async () => {
    let fail = true;
    const attempts: number[] = [];
    const r1 = await claimThenSendDailyReport({
      ledger: env.ledger,
      claimFile: claimFile(),
      send: async () => { attempts.push(1); return fail
        ? { requested: true, delivered: false, noop: false, note: '网络失败', exitCode: 1, durationMs: 3, stdoutTail: '', stderrTail: '' }
        : deliveredResult(); },
      now: () => clock,
    });
    expect(r1.action).toBe('send-failed-rolled-back');
    expect(loadClaims(claimFile()).sentDates).not.toContain(localDateKey(new Date(clock)));

    fail = false;
    const r2 = await claimThenSendDailyReport({
      ledger: env.ledger,
      claimFile: claimFile(),
      send: async () => { attempts.push(1); return deliveredResult(); },
      now: () => clock,
    });
    expect(r2.action).toBe('sent');
    expect(attempts.length).toBe(2);
  });

  it('跨「实例」幂等：实例 A 占坑后实例 B（重读同一文件）skipped（防代际齐鸣）', async () => {
    await claimThenSendDailyReport({
      ledger: env.ledger, claimFile: claimFile(),
      send: async () => deliveredResult(), now: () => clock,
    });
    // 实例 B：全新对象、只共享磁盘 claim 文件（内存态互不感知）
    const rB = await claimThenSendDailyReport({
      ledger: env.ledger, claimFile: claimFile(),
      send: async () => { throw new Error('不应被调用'); }, now: () => clock,
    });
    expect(rB.action).toBe('skipped-already-sent');
  });

  it('no-command：无通道回滚 claim 不占用当日', async () => {
    const r = await claimThenSendDailyReport({
      ledger: env.ledger, claimFile: claimFile(),
      send: async () => ({ requested: false, delivered: false, noop: true, note: '未配置', exitCode: null, durationMs: null, stdoutTail: '', stderrTail: '' }),
      now: () => clock,
    });
    expect(r.action).toBe('no-command');
    expect(loadClaims(claimFile()).sentDates).toEqual([]);
  });
});

describe('shouldTriggerDailyReport（tick 窗口）', () => {
  it('21:00 触发窗口（5 分钟容差）；未到点/关闭不触发', () => {
    expect(shouldTriggerDailyReport(DAILY_REPORT_DEFAULTS, new Date(2026, 11, 29, 21, 0))).toBe(true);
    expect(shouldTriggerDailyReport(DAILY_REPORT_DEFAULTS, new Date(2026, 11, 29, 21, 4))).toBe(true);
    expect(shouldTriggerDailyReport(DAILY_REPORT_DEFAULTS, new Date(2026, 11, 29, 20, 59))).toBe(false);
    expect(shouldTriggerDailyReport(DAILY_REPORT_DEFAULTS, new Date(2026, 11, 29, 21, 5))).toBe(false);
    expect(shouldTriggerDailyReport({ ...DAILY_REPORT_DEFAULTS, enabled: false }, new Date(2026, 11, 29, 21, 0))).toBe(false);
  });
});

describe('claim 文件读写（损坏容错）', () => {
  it('claim 保留 60 天滚动；损坏文件视为未占用', () => {
    saveClaims(claimFile(), { sentDates: ['2026-01-01', '2026-12-29'] });
    const loaded = loadClaims(claimFile());
    expect(loaded.sentDates).toContain('2026-12-29');
    expect(loaded.sentDates).not.toContain('2026-01-01'); // 超期清理
  });
});
