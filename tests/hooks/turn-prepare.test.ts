/**
 * tests/hooks/turn-prepare.test.ts — agent_turn_prepare 注入钩子离线单测（fail-open 全覆盖）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildTurnInjection,
  createTurnPrepareHook,
  formatTurnInjection,
  formatTurnTaskLine,
  ledgerTaskLoader,
  TURN_PREPARE_MAX_LINES,
} from '../../src/hooks/turn-prepare.js';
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

describe('回合注入文本生成', () => {
  it('无任务 → null（零注入，零 token 开销）', () => {
    expect(formatTurnInjection([], clock)).toBeNull();
  });

  it('有任务：表头 + 任务行（id/标签/状态/已耗时）+ 尾注 ≤15 行', () => {
    const text = formatTurnInjection(
      [
        { id: 'hboc_a', tag: 'wb-dev', status: 'running', startedAt: clock - 125_000 },
        { id: 'hboc_b', tag: null, status: 'pending-confirm', startedAt: null },
      ],
      clock,
    );
    if (text === null) throw new Error('应生成注入文本');
    const lines = text.split('\n');
    expect(lines[0]).toContain('2 个');
    expect(text).toContain('hboc_a（wb-dev · running · 已 2m）');
    expect(text).toContain('hboc_b（notag · pending-confirm）');
    expect(text).toContain('oc_tasks');
    expect(lines.length).toBe(4);
    expect(lines.length).toBeLessThanOrEqual(TURN_PREPARE_MAX_LINES);
  });

  it('超 15 行折叠：任务行截断 + 折叠行标注总数', () => {
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      id: `hboc_${i}`,
      tag: 'wb-dev',
      status: 'running' as const,
      startedAt: clock,
    }));
    const text = formatTurnInjection(tasks, clock);
    if (text === null) throw new Error('应生成注入文本');
    const lines = text.split('\n');
    expect(lines.length).toBe(TURN_PREPARE_MAX_LINES);
    expect(text).toContain('…等共 20 个');
    expect(text).not.toContain('hboc_19（'); // 尾部任务已折叠
  });

  it('已耗时格式：<1m / Xm / XhYm', () => {
    expect(formatTurnTaskLine({ id: 'a', tag: null, status: 'running', startedAt: clock - 30_000 }, clock)).toContain('<1m');
    expect(formatTurnTaskLine({ id: 'a', tag: null, status: 'running', startedAt: clock - 5 * 60_000 }, clock)).toContain('5m');
    expect(formatTurnTaskLine({ id: 'a', tag: null, status: 'running', startedAt: clock - 80 * 60_000 }, clock)).toContain('1h20m');
  });
});

describe('超时保护与 fail-open', () => {
  it('装载超时 → undefined（不拖慢回合，race 兜底）', async () => {
    const text = await buildTurnInjection({
      loadTasks: () => new Promise(() => {}), // 永不完成
      timeoutMs: 20,
      now: () => clock,
    });
    expect(text).toBeUndefined();
  });

  it('装载抛异常 → undefined（fail-open）', async () => {
    const text = await buildTurnInjection({
      loadTasks: () => {
        throw new Error('ledger 炸了');
      },
      now: () => clock,
    });
    expect(text).toBeUndefined();
  });

  it('钩子处理器异常吞掉返回 undefined，绝不抛出', async () => {
    const handler = createTurnPrepareHook({
      loadTasks: () => {
        throw new Error('boom');
      },
      now: () => clock,
    });
    await expect(handler({}, {})).resolves.toBeUndefined();
  });

  it('钩子处理器正常路径：返回 { appendContext }', async () => {
    const handler = createTurnPrepareHook({
      loadTasks: () => [{ id: 'hboc_x', tag: 'wb-dev', status: 'running', startedAt: clock }],
      now: () => clock,
    });
    const result = await handler({}, {});
    expect(result?.appendContext).toContain('hboc_x');
  });
});

describe('台账派生装载器（ledgerTaskLoader）', () => {
  it('running + pending-confirm 全量入列，startedAt 原样透传', () => {
    env.ledger.insertTask({ tag: 'wb-dev', title: 'a', status: 'running', source: 'acp', startedAt: clock - 10_000 });
    env.ledger.insertTask({ tag: null, title: 'b', status: 'pending-confirm', source: 'acp', startedAt: null });
    env.ledger.insertTask({ tag: 'wb-dev', title: 'c', status: 'success', source: 'acp', startedAt: clock }); // 终态不注入
    const tasks = ledgerTaskLoader(() => env.ledger)();
    expect(tasks.length).toBe(2);
    expect(tasks.map((t) => t.status).sort()).toEqual(['pending-confirm', 'running']);
    expect(tasks.find((t) => t.id.startsWith('hboc_'))).toBeDefined();
  });

  it('空台账 → 空数组 → 零注入', async () => {
    const text = await buildTurnInjection({
      loadTasks: ledgerTaskLoader(() => env.ledger),
      now: () => clock,
    });
    expect(text).toBeUndefined(); // null → undefined（钩子语义：不注入）
  });
});
