/**
 * tests/lifecycle/lost-sweep.test.ts — running 残留僵尸清扫离线单测
 *（pidAlive/now 可注入，真实 Ledger @ 临时目录，零网络零真实进程探测）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SWEEP_TIMEOUT_MS,
  defaultPidAlive,
  judgeLostCandidate,
  sweepOnce,
  type LostSweepDeps,
} from '../../src/lifecycle/lost-sweep.js';
import { makeTestRuntime, type TestRuntime } from '../tools/helpers.js';

let env: TestRuntime;
let clock: number;

beforeEach(() => {
  clock = 1_700_000_000_000;
  env = makeTestRuntime({ now: () => clock });
});
afterEach(() => {
  env.ledger.close();
});

/** 快捷构造 sweep deps（注入假 pidAlive / 固定时钟） */
function makeSweep(overrides: Partial<LostSweepDeps> = {}): LostSweepDeps {
  return {
    ledger: env.ledger,
    now: () => clock,
    pidAlive: () => true,
    defaultTimeoutMs: 600_000,
    ...overrides,
  };
}

describe('judgeLostCandidate 单条判定（纯函数）', () => {
  const pidAlive = (pid: number) => pid > 0;

  it('exec 来源 pid 消失 → pid-gone（附原因）', () => {
    const rec = env.ledger.insertTask({ tag: 't', title: 'x', status: 'running', source: 'exec', startedAt: clock - 1000, pid: -1 });
    const verdict = judgeLostCandidate(env.ledger.getTask(rec.id)!, { now: clock, pidAlive, defaultTimeoutMs: 600_000 });
    expect(verdict?.kind).toBe('pid-gone');
    expect(verdict?.reason).toContain('pid');
  });

  it('headless 来源 pid 消失 → pid-gone', () => {
    const rec = env.ledger.insertTask({ tag: 't', title: 'x', status: 'running', source: 'headless', startedAt: clock - 1000, pid: -5 });
    expect(judgeLostCandidate(env.ledger.getTask(rec.id)!, { now: clock, pidAlive, defaultTimeoutMs: 600_000 })?.kind).toBe('pid-gone');
  });

  it('pid 存活且未超时 → 不判定（null）', () => {
    const rec = env.ledger.insertTask({ tag: 't', title: 'x', status: 'running', source: 'exec', startedAt: clock - 1000, pid: 123 });
    expect(judgeLostCandidate(env.ledger.getTask(rec.id)!, { now: clock, pidAlive, defaultTimeoutMs: 600_000 })).toBeNull();
  });

  it('acp 来源无本机 pid 语义：不做 pid 判定，只走超时', () => {
    const rec = env.ledger.insertTask({ tag: 't', title: 'x', status: 'running', source: 'acp', startedAt: clock - 1000, pid: -99 });
    expect(judgeLostCandidate(env.ledger.getTask(rec.id)!, { now: clock, pidAlive, defaultTimeoutMs: 600_000 })).toBeNull();
  });

  it('超时未结算（meta.timeoutMs 命中）→ timeout-unsettled', () => {
    const rec = env.ledger.insertTask({ tag: 't', title: 'x', status: 'running', source: 'acp', startedAt: clock - 120_000, meta: { timeoutMs: 60_000 } });
    const verdict = judgeLostCandidate(env.ledger.getTask(rec.id)!, { now: clock, pidAlive, defaultTimeoutMs: 600_000 });
    expect(verdict?.kind).toBe('timeout-unsettled');
    expect(verdict?.reason).toContain('60000');
  });

  it('meta.timeoutMs 缺失 → 兜底 defaultTimeoutMs 生效', () => {
    const rec = env.ledger.insertTask({ tag: 't', title: 'x', status: 'running', source: 'acp', startedAt: clock - 700_000 });
    expect(judgeLostCandidate(env.ledger.getTask(rec.id)!, { now: clock, pidAlive, defaultTimeoutMs: 600_000 })?.kind).toBe('timeout-unsettled');
    // 未超默认阈值 → 不判
    const fresh = env.ledger.insertTask({ tag: 't', title: 'y', status: 'running', source: 'acp', startedAt: clock - 100_000 });
    expect(judgeLostCandidate(env.ledger.getTask(fresh.id)!, { now: clock, pidAlive, defaultTimeoutMs: 600_000 })).toBeNull();
  });

  it('pending-confirm / success 不在清扫语义内（只扫 running）', () => {
    const pending = env.ledger.insertTask({ tag: 't', title: 'x', status: 'pending-confirm', source: 'exec', startedAt: null, pid: -1 });
    const done = env.ledger.insertTask({ tag: 't', title: 'y', status: 'success', source: 'exec', startedAt: clock - 1000, pid: -1 });
    expect(judgeLostCandidate(env.ledger.getTask(pending.id)!, { now: clock, pidAlive, defaultTimeoutMs: 1 })).toBeNull();
    expect(judgeLostCandidate(env.ledger.getTask(done.id)!, { now: clock, pidAlive, defaultTimeoutMs: 1 })).toBeNull();
  });

  it('边界：恰好等于阈值不判（now-startedAt > timeoutMs 严格大于）', () => {
    const rec = env.ledger.insertTask({ tag: 't', title: 'x', status: 'running', source: 'acp', startedAt: clock - 600_000 });
    expect(judgeLostCandidate(env.ledger.getTask(rec.id)!, { now: clock, pidAlive, defaultTimeoutMs: 600_000 })).toBeNull();
  });
});

describe('sweepOnce 全量清扫', () => {
  it('pid 消失 + 超时两类都命中：标 lost 附原因 + result 事件 + checkpoint', () => {
    const dead = env.ledger.insertTask({ tag: 'wb-dev', title: '死进程', status: 'running', source: 'exec', startedAt: clock - 50_000, pid: -1 });
    const slow = env.ledger.insertTask({ tag: 'wb-dev', title: '超时未回', status: 'running', source: 'acp', startedAt: clock - 700_000, meta: { timeoutMs: 600_000 } });
    const healthy = env.ledger.insertTask({ tag: 'wb-dev', title: '健在', status: 'running', source: 'exec', startedAt: clock - 50_000, pid: 123 });

    const result = sweepOnce(makeSweep({ pidAlive: (pid) => pid > 0 }));
    expect(result.checked).toBe(3);
    expect(result.lostCount).toBe(2);
    expect(result.skippedTerminal).toBe(0);
    expect(env.ledger.getTask(dead.id)?.status).toBe('lost');
    expect(env.ledger.getTask(dead.id)?.errorText).toContain('pid');
    expect(env.ledger.getTask(dead.id)?.meta?.['lostReason']).toBe('pid-gone');
    expect(env.ledger.getTask(slow.id)?.status).toBe('lost');
    expect(env.ledger.getTask(slow.id)?.meta?.['lostReason']).toBe('timeout-unsettled');
    expect(env.ledger.getTask(healthy.id)?.status).toBe('running'); // 健在不误杀
    for (const id of [dead.id, slow.id]) {
      const events = env.ledger.listEvents(id);
      expect(events.some((e) => e.kind === 'result')).toBe(true);
    }
    expect(result.checkedAt).toBe(clock);
    expect(result.entries.every((entry) => entry.applied)).toBe(true);
  });

  it('终态竞态：清扫读到陈旧 running 视图但 ledger 终态保护拒绝 → skippedTerminal 计数', () => {
    const racing = env.ledger.insertTask({ tag: 't', title: 'race', status: 'running', source: 'acp', startedAt: clock - 700_000, meta: { timeoutMs: 600_000 } });
    // 主通道抢先结算
    env.ledger.updateTaskStatus(racing.id, 'success', { endedAt: clock });
    expect(env.ledger.getTask(racing.id)?.status).toBe('success');
    // 现实主路径：已结算记录离开 running 名单 → checked 不含它
    const normal = sweepOnce(makeSweep());
    expect(normal.checked).toBe(0);
    expect(normal.lostCount).toBe(0);
    // 防御路径：并发场景 listTasks 返回陈旧快照（结算前的 running 记录对象），
    // updateTaskStatus 的 terminal-settled 保护 → skippedTerminal 计数，不覆写终态
    const staleSnapshot = { ...env.ledger.getTask(racing.id)!, status: 'running' as const };
    const staleLedger = new Proxy(env.ledger, {
      get(target, prop, receiver) {
        if (prop === 'listTasks') {
          return () => [staleSnapshot];
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const raced = sweepOnce(makeSweep({ ledger: staleLedger as typeof env.ledger }));
    expect(raced.lostCount).toBe(0);
    expect(raced.skippedTerminal).toBe(1);
    expect(env.ledger.getTask(racing.id)?.status).toBe('success'); // 先到先得，终态不覆写
  });

  it('defaultTimeoutMs 可注入（config.defaultTimeoutMs 桥接）', () => {
    const rec = env.ledger.insertTask({ tag: 't', title: 'short-leash', status: 'running', source: 'acp', startedAt: clock - 30_000 });
    const result = sweepOnce(makeSweep({ defaultTimeoutMs: 20_000 }));
    expect(result.lostCount).toBe(1);
    expect(env.ledger.getTask(rec.id)?.status).toBe('lost');
  });

  it('空台账清扫：0 条不炸', () => {
    const result = sweepOnce(makeSweep());
    expect(result).toMatchObject({ checked: 0, lostCount: 0, skippedTerminal: 0 });
    expect(result.entries).toEqual([]);
  });

  it('幂等：连跑两次，第二次不再产出新 lost（终态保护）', () => {
    env.ledger.insertTask({ tag: 't', title: 'zombie', status: 'running', source: 'acp', startedAt: clock - 700_000, meta: { timeoutMs: 600_000 } });
    const first = sweepOnce(makeSweep());
    expect(first.lostCount).toBe(1);
    const second = sweepOnce(makeSweep());
    expect(second.checked).toBe(0); // lost 已不在 running 名单
    expect(second.lostCount).toBe(0);
  });
});

describe('defaultPidAlive（真实探测语义，仅安全信号 0）', () => {
  it('当前进程 pid 存活；不可能存在的 pid 不存活', () => {
    expect(defaultPidAlive(process.pid)).toBe(true);
    expect(defaultPidAlive(2 ** 22)).toBe(false); // macOS pid 上限 ~99998，安全
  });

  it('DEFAULT_SWEEP_TIMEOUT_MS 对齐全局默认 10m', () => {
    expect(DEFAULT_SWEEP_TIMEOUT_MS).toBe(600_000);
  });
});
