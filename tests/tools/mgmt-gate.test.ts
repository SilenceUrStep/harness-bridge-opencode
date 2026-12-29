/**
 * tests/tools/mgmt-gate.test.ts — 管理域统一确认闸门离线单测（P1-1 任务书「统一闸门设计」）。
 *
 * 覆盖三档语义：写默认 required（pendingConfirm + 落卡）、token 二次执行（卡转
 * success/failed）、破坏性强制两段式（即使 confirm:'auto'）、token 校验（无效/
 * 已消费/跨操作复用）、台账纪律（source='mgmt' + confirm/result 事件）、
 * mgmt pending 卡不被 lost-sweep 误标。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMgmtWrite, stableDigest, findPendingCardByToken } from '../../src/tools/mgmt-gate.js';
import { sweepOnce } from '../../src/lifecycle/lost-sweep.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';

let env: TestRuntime;
let clock: number;
let executeCalls: number;

beforeEach(() => {
  clock = 1_760_000_000_000;
  env = makeTestRuntime({ now: () => clock });
  executeCalls = 0;
});
afterEach(() => {
  env.ledger.close();
});

function makeExecute(payload: Record<string, unknown> = { done: true }): () => Promise<Record<string, unknown>> {
  return async () => {
    executeCalls += 1;
    return payload;
  };
}

function makeDescriptor(overrides: Partial<Parameters<typeof runMgmtWrite>[1]> = {}): Parameters<typeof runMgmtWrite>[1] {
  return {
    domain: 'test',
    action: '测试写动作（mock）',
    affects: ['对象 A', '对象 B'],
    destructive: false,
    digest: { target: 'a' },
    execute: makeExecute(),
    ...overrides,
  };
}

describe('mgmt-gate 写档默认 required（两段式第一阶段）', () => {
  it('confirm 缺省：不执行写，返回 pendingConfirm + 落 pending-confirm 卡（source=mgmt, tag=mgmt:test）', async () => {
    const result = await runMgmtWrite(env.rt, makeDescriptor());
    expect(executeCalls).toBe(0);
    if ('error' in result || result.confirmed !== false) throw new Error('应为 pending 结果');
    expect(result.pendingConfirm.action).toBe('测试写动作（mock）');
    expect(result.pendingConfirm.affects).toEqual(['对象 A', '对象 B']);
    expect(result.pendingConfirm.confirmToken).toMatch(/[0-9a-f-]{36}/);

    const card = env.ledger.getTask(result.cardId);
    expect(card?.status).toBe('pending-confirm');
    expect(card?.source).toBe('mgmt');
    expect(card?.tag).toBe('mgmt:test');
    expect(card?.title).toBe('测试写动作（mock）');
    expect(card?.meta?.['confirmToken']).toBe(result.pendingConfirm.confirmToken);
    expect(card?.meta?.['digest']).toBe(stableDigest({ target: 'a' }));
    // 挂起留痕：confirm 事件
    const events = env.ledger.listEvents(result.cardId);
    expect(events.some((e) => e.kind === 'confirm' && (e.payload as Record<string, unknown>)?.['action'] === '测试写动作（mock）')).toBe(true);
    // 台账清单视角：pending-confirm + source=mgmt 可查（token 定位入口）
    expect(findPendingCardByToken(env.ledger, result.pendingConfirm.confirmToken)?.id).toBe(result.cardId);
  });

  it("confirm:'required' 与缺省同语义；pendingConfirm 不含原始参数（digest 代替）", async () => {
    const result = await runMgmtWrite(env.rt, makeDescriptor(), 'required');
    if ('error' in result || result.confirmed !== false) throw new Error('应为 pending 结果');
    expect(executeCalls).toBe(0);
    expect(JSON.stringify(result.pendingConfirm)).not.toContain('secret');
  });
});

describe('mgmt-gate 非破坏性 confirm:auto 直通执行', () => {
  it("confirm:'auto'（无 token）→ 直接执行 + 卡 success + result 事件（含动作与影响面）", async () => {
    const result = await runMgmtWrite(env.rt, makeDescriptor(), 'auto');
    expect(executeCalls).toBe(1);
    if ('error' in result || result.confirmed !== true) throw new Error('应为 executed 结果');
    expect(result.result).toEqual({ done: true });
    const card = env.ledger.getTask(result.cardId);
    expect(card?.status).toBe('success');
    expect(card?.source).toBe('mgmt');
    expect(card?.endedAt).not.toBeNull();
    const events = env.ledger.listEvents(result.cardId);
    const resultEvent = events.find((e) => e.kind === 'result');
    expect(resultEvent?.payload).toMatchObject({ action: '测试写动作（mock）', affects: ['对象 A', '对象 B'], outcome: 'success' });
  });

  it('执行体返回 {error} → 卡 failed + result failed；执行体抛异常 → 卡 failed（fail-loud）', async () => {
    const known = await runMgmtWrite(env.rt, makeDescriptor({ execute: makeExecute({ error: '已知失败' }) }), 'auto');
    if ('error' in known || known.confirmed !== true) throw new Error('应为 executed 结果');
    expect(known.result.error).toBe('已知失败');
    expect(env.ledger.getTask(known.cardId)?.status).toBe('failed');

    const thrown = await runMgmtWrite(
      env.rt,
      makeDescriptor({
        execute: async () => {
          executeCalls += 1;
          throw new Error('boom');
        },
      }),
      'auto',
    );
    if ('error' in thrown || thrown.confirmed !== true) throw new Error('应为 executed 结果');
    expect(thrown.result.error).toContain('boom');
    expect(env.ledger.getTask(thrown.cardId)?.status).toBe('failed');
    expect(env.ledger.getTask(thrown.cardId)?.errorText).toContain('boom');
  });
});

describe('mgmt-gate 破坏性强制两段式', () => {
  it("破坏性 + confirm:'auto'（无 token）→ 仍 pending（不执行写），affects 如实透传", async () => {
    const result = await runMgmtWrite(env.rt, makeDescriptor({ destructive: true }), 'auto');
    expect(executeCalls).toBe(0);
    if ('error' in result || result.confirmed !== false) throw new Error('破坏性操作即使 auto 也应强制两段式');
    expect(result.pendingConfirm.affects).toEqual(['对象 A', '对象 B']);
    const card = env.ledger.getTask(result.cardId);
    expect(card?.meta?.['destructive']).toBe(true);
    const events = env.ledger.listEvents(result.cardId);
    expect(events.find((e) => e.kind === 'confirm')?.payload).toMatchObject({ destructive: true });
  });

  it('破坏性 + token 二次调用 → 执行 + 卡转 success', async () => {
    const first = await runMgmtWrite(env.rt, makeDescriptor({ destructive: true }));
    if ('error' in first || first.confirmed !== false) throw new Error('应为 pending 结果');
    const second = await runMgmtWrite(
      env.rt,
      makeDescriptor({ destructive: true }),
      'auto',
      first.pendingConfirm.confirmToken,
    );
    expect(executeCalls).toBe(1);
    if ('error' in second || second.confirmed !== true) throw new Error('token 二次调用应执行');
    expect(env.ledger.getTask(second.cardId)?.status).toBe('success');
  });
});

describe('mgmt-gate token 校验', () => {
  it('token 二次调用执行并结算；同 token 复放（卡已终态）→ 显性报错', async () => {
    const first = await runMgmtWrite(env.rt, makeDescriptor());
    if ('error' in first || first.confirmed !== false) throw new Error('应为 pending 结果');
    const token = first.pendingConfirm.confirmToken;
    const second = await runMgmtWrite(env.rt, makeDescriptor(), 'auto', token);
    expect(executeCalls).toBe(1);
    if ('error' in second || second.confirmed !== true) throw new Error('token 执行应成功');
    expect(env.ledger.getTask(second.cardId)?.status).toBe('success');
    // 复放：卡已终态，token 失效
    const replay = await runMgmtWrite(env.rt, makeDescriptor(), 'auto', token);
    expect(executeCalls).toBe(1); // 未再执行
    expect('error' in replay && replay.error).toContain('无效或已消费');
  });

  it('完全随机的 token → 显性报错', async () => {
    const replay = await runMgmtWrite(env.rt, makeDescriptor(), 'auto', '00000000-0000-0000-0000-000000000000');
    expect('error' in replay && replay.error).toContain('无效或已消费');
  });

  it('token 跨操作复用（action/参数摘要不一致）→ 显性报错且不执行', async () => {
    const first = await runMgmtWrite(env.rt, makeDescriptor());
    if ('error' in first || first.confirmed !== false) throw new Error('应为 pending 结果');
    const hijack = await runMgmtWrite(
      env.rt,
      makeDescriptor({ action: '另一个动作', digest: { target: 'b' } }),
      'auto',
      first.pendingConfirm.confirmToken,
    );
    expect(executeCalls).toBe(0);
    expect('error' in hijack && hijack.error).toContain('不匹配');
    // 挂起卡仍在等待原操作
    expect(env.ledger.getTask(first.cardId)?.status).toBe('pending-confirm');
  });

  it('多张挂起卡按 token 精确定位（互不串卡）', async () => {
    const first = await runMgmtWrite(env.rt, makeDescriptor());
    const second = await runMgmtWrite(env.rt, makeDescriptor({ action: '第二个动作', digest: { target: 'b' } }));
    if ('error' in first || 'error' in second || first.confirmed !== false || second.confirmed !== false) {
      throw new Error('两张都应 pending');
    }
    const execSecond = await runMgmtWrite(env.rt, makeDescriptor({ action: '第二个动作', digest: { target: 'b' } }), 'auto', second.pendingConfirm.confirmToken);
    if ('error' in execSecond || execSecond.confirmed !== true) throw new Error('第二个 token 应执行');
    expect(env.ledger.getTask(first.cardId)?.status).toBe('pending-confirm'); // 第一张不受影响
    expect(executeCalls).toBe(1);
  });
});

describe('mgmt-gate 参数摘要（stableDigest）', () => {
  it('键序无关、数组保序、嵌套一致', () => {
    expect(stableDigest({ a: 1, b: { c: 2, d: 3 } })).toBe(stableDigest({ b: { d: 3, c: 2 }, a: 1 }));
    expect(stableDigest({ arr: [1, 2] })).not.toBe(stableDigest({ arr: [2, 1] }));
    expect(stableDigest({})).not.toBe(stableDigest({ a: null }));
  });
});

describe('mgmt pending 卡不被 lost-sweep 清扫（P1-1 任务书）', () => {
  it('mgmt pending-confirm 卡长期等待也不被标 lost；同库 acp running 超时卡正常被扫', async () => {
    const pending = await runMgmtWrite(env.rt, makeDescriptor());
    if ('error' in pending || pending.confirmed !== false) throw new Error('应为 pending 结果');
    // 同库塞一张 acp running 超时卡（对照：清扫主语义不受影响）
    env.ledger.insertTask({
      tag: 'wb-dev',
      title: '超时残留',
      status: 'running',
      source: 'acp',
      startedAt: clock - 10_000_000, // 远超默认超时
      meta: { timeoutMs: 600_000 },
    });

    const sweep = sweepOnce({ ledger: env.ledger, now: () => clock + 1 });
    expect(sweep.lostCount).toBe(1); // 只清 acp 对照卡
    expect(env.ledger.getTask(pending.cardId)?.status).toBe('pending-confirm'); // mgmt 卡原样保留
    expect(findPendingCardByToken(env.ledger, pending.pendingConfirm.confirmToken)?.id).toBe(pending.cardId); // token 仍可完成确认
  });
});
