/**
 * tests/observability/workboard.test.ts — Workboard 投影离线单测（fail-open + 幂等锚）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkboardCard, updateWorkboardCard } from '../../src/observability/workboard.js';
import { makeTestRuntime, type TestRuntime } from '../tools/helpers.js';

let env: TestRuntime;
let clock: number;
const logs: string[] = [];

beforeEach(() => {
  clock = 1_700_000_000_000;
  env = makeTestRuntime({ now: () => clock });
  logs.length = 0;
});
afterEach(() => {
  env.ledger.close();
});

const logStub = {
  info: (m: string) => logs.push(`info:${m}`),
  warn: (m: string) => logs.push(`warn:${m}`),
  error: (m: string) => logs.push(`error:${m}`),
};

describe('createWorkboardCard（落卡）', () => {
  it('建卡成功 → 返回 cardId 并写入 meta.workboardCardId（幂等锚）', async () => {
    const rec = env.ledger.insertTask({ tag: 'wb-dev', title: '任务A', status: 'running', source: 'acp', startedAt: clock, meta: {} });
    const r = await createWorkboardCard(
      { ledger: env.ledger, log: logStub, call: async (method, params) => {
        expect(method).toBe('workboard.cards.create');
        expect(params['status']).toBe('running');
        return { id: 'card_1' };
      } },
      { id: rec.id, title: '任务A', tag: 'wb-dev' },
    );
    expect(r.cardId).toBe('card_1');
    expect(env.ledger.getTask(rec.id)?.meta?.['workboardCardId']).toBe('card_1');
    expect(logs.some((l) => l.startsWith('info:Workboard 卡片已建'))).toBe(true);
  });

  it('建卡返回嵌套形状 {card:{id}} → 同样解析出 cardId 并写入 meta.workboardCardId', async () => {
    const rec = env.ledger.insertTask({ tag: 'wb-dev', title: '任务E', status: 'running', source: 'acp', startedAt: clock, meta: {} });
    const r = await createWorkboardCard(
      { ledger: env.ledger, log: logStub, call: async (method) => {
        expect(method).toBe('workboard.cards.create');
        return { card: { id: 'card_nested_1' } };
      } },
      { id: rec.id, title: '任务E', tag: 'wb-dev' },
    );
    expect(r.cardId).toBe('card_nested_1');
    expect(env.ledger.getTask(rec.id)?.meta?.['workboardCardId']).toBe('card_nested_1');
    expect(logs.some((l) => l.startsWith('info:Workboard 卡片已建'))).toBe(true);
    expect(logs.some((l) => l.startsWith('warn:'))).toBe(false);
  });

  it('RPC 失败 → fail-open（不抛出、不写锚、留痕）', async () => {
    const rec = env.ledger.insertTask({ tag: '', title: 'B', status: 'running', source: 'acp', startedAt: clock, meta: {} });
    const r = await createWorkboardCard(
      { ledger: env.ledger, log: logStub, call: async () => { throw new Error('workboard 404'); } },
      { id: rec.id, title: 'B', tag: null },
    );
    expect(r.cardId).toBeNull();
    expect(env.ledger.getTask(rec.id)?.meta?.['workboardCardId']).toBeUndefined();
    expect(logs.some((l) => l.includes('fail-open'))).toBe(true);
  });
});

describe('updateWorkboardCard（终态同步）', () => {
  it('有卡锚 → update 状态映射（success→done/failed→blocked）；无锚静默跳过', async () => {
    const rec = env.ledger.insertTask({ tag: '', title: 'C', status: 'running', source: 'acp', startedAt: clock, meta: { workboardCardId: 'card_9' } });
    env.ledger.updateTaskStatus(rec.id, 'success', {});
    const calls: string[] = [];
    await updateWorkboardCard(
      { ledger: env.ledger, log: logStub, call: async (method, params) => {
        calls.push(`${method}:${String(params['status'])}`);
        return {};
      } },
      { id: rec.id, status: 'success', title: 'C' },
    );
    expect(calls).toEqual(['workboard.cards.update:done']);

    const rec2 = env.ledger.insertTask({ tag: '', title: 'D', status: 'success', source: 'acp', startedAt: clock, meta: {} });
    await updateWorkboardCard(
      { ledger: env.ledger, log: logStub, call: async () => { throw new Error('不应被调用'); } },
      { id: rec2.id, status: 'success', title: 'D' },
    );
    expect(logs.some((l) => l.includes('不应被调用'))).toBe(false);
  });
});
