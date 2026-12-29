/**
 * tests/observability/alert.test.ts — 失败告警/成功通知/落盘补发离线单测
 * （send 注入假通道、sleep 直通、claim 与 pending-alerts 目录均在临时目录，零真实通知）。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAlertPayload,
  dispatchSuccessNotify,
  dispatchTaskAlert,
  isAlertWorthyStatus,
  PENDING_ALERTS_DIRNAME,
  replayPendingAlerts,
  routeSettlementNotify,
  spoolPendingAlert,
  DEFAULT_ALERT_MAX_RETRIES,
} from '../../src/observability/alert.js';
import type { NotifyPayload, NotifyResult } from '../../src/observability/notify.js';
import { checkOrCreate } from '../../src/core/dedup.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hboc-alert-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const TASK_FAILED = {
  id: 'hboc_alert_1',
  tag: 'wb-dev',
  title: '重构登录模块',
  status: 'failed' as const,
  durationMs: 240_000,
  errorText: 'exit=1 编译失败',
};

function okResult(): NotifyResult {
  return { requested: true, delivered: true, noop: false, note: 'ok', exitCode: 0, durationMs: 1, stdoutTail: '', stderrTail: '' };
}
function failResult(): NotifyResult {
  return { requested: true, delivered: false, noop: false, note: 'send failed', exitCode: 1, durationMs: 1, stdoutTail: '', stderrTail: '' };
}
function noopResult(): NotifyResult {
  return { requested: false, delivered: false, noop: true, note: 'notifyCommand 未配置', exitCode: null, durationMs: null, stdoutTail: '', stderrTail: '' };
}

/** AlertDeps 快捷构造：假 send + sleep 直通 */
function makeDeps(send: (payload: NotifyPayload) => Promise<NotifyResult>, extra: Record<string, unknown> = {}) {
  return { dataDir: dir, send, sleep: async () => {}, ...extra };
}

describe('口径与路由纯函数', () => {
  it('失败必推口径：failed/timeout/lost 告警；success/running 不告警', () => {
    expect(isAlertWorthyStatus('failed')).toBe(true);
    expect(isAlertWorthyStatus('timeout')).toBe(true);
    expect(isAlertWorthyStatus('lost')).toBe(true);
    expect(isAlertWorthyStatus('success')).toBe(false);
    expect(isAlertWorthyStatus('running')).toBe(false);
    expect(isAlertWorthyStatus('pending-confirm')).toBe(false);
  });

  it('routeSettlementNotify：success → 成功通知；失败终态 → 告警；非终态 → null', () => {
    expect(routeSettlementNotify({ ...TASK_FAILED, status: 'success' })).toBe('success-notify');
    expect(routeSettlementNotify(TASK_FAILED)).toBe('alert');
    expect(routeSettlementNotify({ ...TASK_FAILED, status: 'timeout' })).toBe('alert');
    expect(routeSettlementNotify({ ...TASK_FAILED, status: 'running' })).toBeNull();
  });

  it('buildAlertPayload：含任务名/标签/状态/耗时/错误摘要 + HB payload 字段', () => {
    const payload = buildAlertPayload(TASK_FAILED);
    expect(payload.summary).toContain('重构登录模块');
    expect(payload.summary).toContain('wb-dev');
    expect(payload.summary).toContain('failed');
    expect(payload.summary).toContain('240s');
    expect(payload.summary).toContain('编译失败');
    expect(payload).toMatchObject({ taskId: TASK_FAILED.id, tag: 'wb-dev', status: 'failed', exitCode: 1, durationMs: 240_000 });
  });

  it('buildAlertPayload：缺省字段不炸（null 标签/无耗时/无错误）', () => {
    const payload = buildAlertPayload({ id: 'hboc_min', status: 'lost' });
    expect(payload.summary).toContain('lost');
    expect(payload.summary).toContain('notag');
    expect(payload.exitCode).toBeNull();
  });
});

describe('dispatchTaskAlert（失败告警主链路）', () => {
  it('首推即达：alerted+delivered=true，不落盘', async () => {
    const send = vi.fn(async () => okResult());
    const result = await dispatchTaskAlert(TASK_FAILED, makeDeps(send));
    expect(result).toMatchObject({ alerted: true, delivered: true, attempts: 1, spooled: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, PENDING_ALERTS_DIRNAME))).toBe(false);
  });

  it('失败重试 alertRetry.max（默认 2）次，退避被调用；仍败落盘 pending-alerts', async () => {
    const send = vi.fn(async () => failResult());
    const sleeps: number[] = [];
    const result = await dispatchTaskAlert(TASK_FAILED, { dataDir: dir, send, sleep: async (ms) => sleeps.push(ms) });
    expect(send).toHaveBeenCalledTimes(1 + DEFAULT_ALERT_MAX_RETRIES);
    expect(sleeps).toEqual([5_000, 5_000]);
    expect(result.spooled).toBe(true);
    expect(result.spoolPath).toContain(PENDING_ALERTS_DIRNAME);
    expect(result.delivered).toBe(false);
    const spooled = JSON.parse(readFileSync(result.spoolPath!, 'utf8'));
    expect(spooled.payload.taskId).toBe(TASK_FAILED.id);
    expect(spooled.attempts).toBe(3);
  });

  it('退避毫秒可注入（maxRetries=1 / backoffMs=0 场景）', async () => {
    const send = vi.fn(async () => failResult());
    const sleeps: number[] = [];
    const result = await dispatchTaskAlert(TASK_FAILED, {
      dataDir: dir,
      send,
      maxRetries: 1,
      backoffMs: 0,
      sleep: async (ms) => sleeps.push(ms),
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([0]);
    expect(result.spooled).toBe(true);
  });

  it('重试中途成功 → delivered=true 不落盘', async () => {
    const send = vi.fn(async () => (send.mock.calls.length === 1 ? failResult() : okResult()));
    const result = await dispatchTaskAlert(TASK_FAILED, makeDeps(send as never));
    expect(result.delivered).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.spooled).toBe(false);
  });

  it('claim-then-send 防重：同任务同状态二次派发被 dedup 跳过', async () => {
    const send = vi.fn(async () => okResult());
    const deps = makeDeps(send);
    const first = await dispatchTaskAlert(TASK_FAILED, deps);
    expect(first.alerted).toBe(true);
    const second = await dispatchTaskAlert(TASK_FAILED, deps);
    expect(second.skipped).toBe('dedup');
    expect(second.alerted).toBe(false);
    expect(send).toHaveBeenCalledTimes(1); // 第二次未触达通道
  });

  it('发送失败释放 claim：修复后同任务可再次派发（不永久占位）', async () => {
    let mode: 'fail' | 'ok' = 'fail';
    const send = vi.fn(async () => (mode === 'fail' ? failResult() : okResult()));
    const deps = { dataDir: dir, send, sleep: async () => {} };
    const first = await dispatchTaskAlert(TASK_FAILED, deps);
    expect(first.spooled).toBe(true);
    mode = 'ok';
    const second = await dispatchTaskAlert(TASK_FAILED, deps);
    expect(second.delivered).toBe(true); // claim 已释放 → 重新派发成功
  });

  it('notifyCommand 未配置（noop）→ skipped=no-command，不重试不落盘不占 claim', async () => {
    const send = vi.fn(async () => noopResult());
    const result = await dispatchTaskAlert(TASK_FAILED, makeDeps(send));
    expect(result).toMatchObject({ skipped: 'no-command', alerted: false, attempts: 1, spooled: false });
    expect(send).toHaveBeenCalledTimes(1);
    // 不占 claim：配置补上后同任务可立即告警
    const ok = await dispatchTaskAlert(TASK_FAILED, makeDeps(vi.fn(async () => okResult())));
    expect(ok.delivered).toBe(true);
  });

  it('非失败终态（running/success）→ skipped=not-worthy，零副作用', async () => {
    const send = vi.fn(async () => okResult());
    const running = await dispatchTaskAlert({ ...TASK_FAILED, status: 'running' }, makeDeps(send));
    expect(running.skipped).toBe('not-worthy');
    const success = await dispatchTaskAlert({ ...TASK_FAILED, status: 'success' }, makeDeps(send));
    expect(success.skipped).toBe('not-worthy');
    expect(send).not.toHaveBeenCalled();
  });

  it('send 通道抛异常：按送达失败计（重试后落盘，不冒泡）', async () => {
    const send = vi.fn(async () => {
      throw new Error('channel exploded');
    });
    const result = await dispatchTaskAlert(TASK_FAILED, makeDeps(send));
    expect(result.delivered).toBe(false);
    expect(result.spooled).toBe(true);
    expect(result.lastResult?.note).toContain('exploded');
  });

  it('timeout/lost 状态同样必推', async () => {
    const send = vi.fn(async () => okResult());
    for (const status of ['timeout', 'lost'] as const) {
      const result = await dispatchTaskAlert({ ...TASK_FAILED, status }, makeDeps(send));
      expect(result.delivered).toBe(true);
    }
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('dispatchSuccessNotify（成功通知阈值过滤）', () => {
  it('耗时 ≥ 阈值 → 送达（summary 与 HB 字段齐全）', async () => {
    const send = vi.fn(async () => okResult());
    const result = await dispatchSuccessNotify(
      { ...TASK_FAILED, status: 'success', durationMs: 120_000 },
      { dataDir: dir, send, successNotifyMinDurationMs: 60_000 },
    );
    expect(result).toMatchObject({ notified: true, delivered: true, skipped: null });
    expect(send.mock.calls[0]?.[0].summary).toContain('success');
  });

  it('耗时 < 阈值 → skipped=threshold（短任务降噪，01 §1.4）', async () => {
    const send = vi.fn(async () => okResult());
    const result = await dispatchSuccessNotify(
      { ...TASK_FAILED, status: 'success', durationMs: 5_000 },
      { dataDir: dir, send, successNotifyMinDurationMs: 60_000 },
    );
    expect(result.skipped).toBe('threshold');
    expect(send).not.toHaveBeenCalled();
  });

  it('耗时未知（null）→ 不推（防噪音）', async () => {
    const result = await dispatchSuccessNotify(
      { ...TASK_FAILED, status: 'success', durationMs: null },
      makeDeps(vi.fn(async () => okResult())),
    );
    expect(result.skipped).toBe('threshold');
  });

  it('非 success 状态 → skipped=not-success', async () => {
    const result = await dispatchSuccessNotify(TASK_FAILED, makeDeps(vi.fn(async () => okResult())));
    expect(result.skipped).toBe('not-success');
  });

  it('成功通知防重：同任务二次派发 dedup 跳过', async () => {
    const send = vi.fn(async () => okResult());
    const deps = { dataDir: dir, send, successNotifyMinDurationMs: 0 };
    const task = { ...TASK_FAILED, status: 'success' as const, durationMs: 120_000 };
    await dispatchSuccessNotify(task, deps);
    const second = await dispatchSuccessNotify(task, deps);
    expect(second.skipped).toBe('dedup');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('noop（未配置）→ skipped=no-command 并释放 claim', async () => {
    const task = { ...TASK_FAILED, status: 'success' as const, durationMs: 120_000 };
    const first = await dispatchSuccessNotify(task, makeDeps(vi.fn(async () => noopResult())));
    expect(first.skipped).toBe('no-command');
    const second = await dispatchSuccessNotify(task, makeDeps(vi.fn(async () => okResult())));
    expect(second.delivered).toBe(true); // claim 未占位
  });
});

describe('pending-alerts 落盘与补发（replayPendingAlerts）', () => {
  it('spoolPendingAlert：JSON 可读（spooledAt + payload），文件名防路径注入', () => {
    const path = spoolPendingAlert({ dataDir: dir, now: () => 123 }, buildAlertPayload(TASK_FAILED), { attempts: 3 });
    expect(path).toContain(`${PENDING_ALERTS_DIRNAME}${'/'}123-hboc_alert_1-failed.json`);
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    expect(parsed.spooledAt).toBe(123);
    expect(parsed.payload.taskId).toBe(TASK_FAILED.id);
    expect(parsed.attempts).toBe(3);
  });

  it('replayPendingAlerts：补发成功即删除；失败保留', async () => {
    spoolPendingAlert({ dataDir: dir }, buildAlertPayload(TASK_FAILED));
    spoolPendingAlert({ dataDir: dir }, buildAlertPayload({ ...TASK_FAILED, id: 'hboc_2', status: 'timeout' }));
    expect(readdirSync(join(dir, PENDING_ALERTS_DIRNAME)).length).toBe(2);

    let mode = 0;
    const send = vi.fn(async () => {
      mode += 1;
      return mode === 1 ? okResult() : failResult();
    });
    const result = await replayPendingAlerts({ dataDir: dir, send });
    expect(result.replayed).toBe(1);
    expect(result.remaining).toBe(1);
    expect(readdirSync(join(dir, PENDING_ALERTS_DIRNAME)).length).toBe(1);
    mode = 99; // 修复后补发成功
    const retry = await replayPendingAlerts({ dataDir: dir, send: async () => okResult() });
    expect(retry.replayed).toBe(1);
    expect(readdirSync(join(dir, PENDING_ALERTS_DIRNAME)).length).toBe(0);
  });

  it('replayPendingAlerts：noop 通道保留原文件（不误删）；损坏 JSON 跳过留痕', async () => {
    mkdirSync(join(dir, PENDING_ALERTS_DIRNAME), { recursive: true });
    spoolPendingAlert({ dataDir: dir }, buildAlertPayload(TASK_FAILED));
    const corrupted = join(dir, PENDING_ALERTS_DIRNAME, 'broken.json');
    require('node:fs').writeFileSync(corrupted, '{not-json', 'utf8');
    const noop = await replayPendingAlerts({ dataDir: dir, send: async () => noopResult() });
    expect(noop.remaining).toBe(2);
    expect(existsSync(corrupted)).toBe(true);
  });

  it('目录不存在 → 0 条补发（无待补发不报错）', async () => {
    const result = await replayPendingAlerts({ dataDir: dir, send: async () => okResult() });
    expect(result).toMatchObject({ replayed: 0, remaining: 0 });
  });
});

describe('dedup claim 文件交互', () => {
  it('checkOrCreate 首次 true / 同 key 二次 false（告警防重依赖的底层语义）', () => {
    const claimFile = join(dir, 'alerts.claim');
    expect(checkOrCreate(claimFile, 'alert:hboc_1:failed')).toBe(true);
    expect(checkOrCreate(claimFile, 'alert:hboc_1:failed')).toBe(false);
    expect(checkOrCreate(claimFile, 'alert:hboc_1:timeout')).toBe(true); // 不同 key 不互斥
  });
});
