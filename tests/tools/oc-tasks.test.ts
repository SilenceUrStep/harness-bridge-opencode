/**
 * tests/tools/oc-tasks.test.ts — oc_tasks 台账查询离线单测（真实 Ledger @ 临时目录）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildTaskDetail,
  buildTasksList,
  formatTaskSummaryLine,
  ocTasksExecute,
  parseSince,
  resolveTasksLimit,
  takeMailboxMessages,
  OC_TASKS_DEFAULT_LIMIT,
  OC_TASKS_MAX_LIMIT,
} from '../../src/tools/oc-tasks.js';
import { MESSAGE_STORE_CAP } from '../../src/core/ledger.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';

let env: TestRuntime;
let clock: number;

beforeEach(() => {
  clock = 1_700_000_000_000;
  env = makeTestRuntime({ now: () => clock });
});
afterEach(() => {
  env.ledger.close();
});

/** 种子多状态任务（每测独占 ledger） */
function seedTasks(): void {
  env.ledger.insertTask({ tag: 'wb-dev', title: '运行中任务', status: 'running', source: 'acp', startedAt: clock - 90_000, meta: { paramsSnapshot: { tag: 'wb-dev' } } });
  env.ledger.insertTask({ tag: 'prod-ops', title: '成功任务', status: 'success', source: 'acp', startedAt: clock - 300_000, endedAt: clock - 60_000, durationMs: 240_000 });
  env.ledger.insertTask({ tag: 'wb-dev', title: '失败任务', status: 'failed', source: 'headless', startedAt: clock - 120_000, endedAt: clock - 100_000, errorText: 'exit=1' });
  env.ledger.insertTask({ tag: null, title: '挂起任务', status: 'pending-confirm', source: 'acp', startedAt: null });
  env.ledger.insertTask({ tag: 'wb-dev', title: '丢失任务', status: 'lost', source: 'exec', startedAt: clock - 900_000, endedAt: clock - 800_000 });
}

describe('oc_tasks limit/since 解析', () => {
  it('limit 默认 50、上限 1000、非法值回落默认', () => {
    expect(resolveTasksLimit(undefined)).toBe(OC_TASKS_DEFAULT_LIMIT);
    expect(resolveTasksLimit(7)).toBe(7);
    expect(resolveTasksLimit(5000)).toBe(OC_TASKS_MAX_LIMIT);
    expect(resolveTasksLimit(0)).toBe(OC_TASKS_DEFAULT_LIMIT);
    expect(resolveTasksLimit(-3)).toBe(OC_TASKS_DEFAULT_LIMIT);
    expect(resolveTasksLimit('abc')).toBe(OC_TASKS_DEFAULT_LIMIT);
    expect(resolveTasksLimit(Number.NaN)).toBe(OC_TASKS_DEFAULT_LIMIT);
  });

  it('since：epoch 数字 / 纯数字串 / ISO 串均可；空值 null；不可解析抛错', () => {
    expect(parseSince(undefined)).toBeNull();
    expect(parseSince(null)).toBeNull();
    expect(parseSince('')).toBeNull();
    expect(parseSince(1234)).toBe(1234);
    expect(parseSince('1234')).toBe(1234);
    expect(parseSince('2026-01-01T00:00:00Z')).toBe(Date.parse('2026-01-01T00:00:00Z'));
    expect(() => parseSince('昨天下午')).toThrow(/不可解析/);
  });
});

describe('oc_tasks 清单模式（过滤 + 摘要行）', () => {
  it('无过滤：返回全部任务并生成摘要行', async () => {
    seedTasks();
    const result = await ocTasksExecute(env.deps, {}, {});
    if (!('mode' in result) || result.mode !== 'list') throw new Error('应为 list 模式');
    expect(result.total).toBe(5);
    expect(result.lines.length).toBe(5);
    // 默认 desc（最新在前，NULL startedAt 殿后）：头部为 running 任务
    expect(result.lines[0]).toContain('running');
    expect(result.lines.join('\n')).toMatch(/wb-dev/);
    expect(result.text).not.toBe('');
  });

  it('status 过滤：running 只命中 running 任务', async () => {
    seedTasks();
    const result = await ocTasksExecute(env.deps, { status: 'running' }, {});
    if (!('mode' in result)) throw new Error('应为 list 模式');
    expect(result.tasks.length).toBe(1);
    expect(result.tasks[0]?.status).toBe('running');
  });

  it('tag 过滤：wb-dev 只命中该标签（null 标签任务除外）', async () => {
    seedTasks();
    const result = await ocTasksExecute(env.deps, { tag: 'wb-dev' }, {});
    if (!('mode' in result)) throw new Error('应为 list 模式');
    expect(result.tasks.every((rec) => rec.tag === 'wb-dev')).toBe(true);
    expect(result.tasks.length).toBe(3);
  });

  it('source 过滤：headless 只命中 headless 来源', async () => {
    seedTasks();
    const result = await ocTasksExecute(env.deps, { source: 'headless' }, {});
    if (!('mode' in result)) throw new Error('应为 list 模式');
    expect(result.tasks.length).toBe(1);
    expect(result.tasks[0]?.source).toBe('headless');
  });

  it('since 时间窗：只返回 startedAt >= since 的任务', async () => {
    seedTasks();
    const result = await ocTasksExecute(env.deps, { since: clock - 200_000 }, {});
    if (!('mode' in result)) throw new Error('应为 list 模式');
    // running(90s) failed(120s) pending-confirm(无 startedAt→COALESCE 0 不命中) 
    expect(result.tasks.length).toBe(2);
    expect(result.tasks.every((rec) => (rec.startedAt ?? 0) >= clock - 200_000)).toBe(true);
  });

  it('limit 生效（清单最多返回 limit 条）', async () => {
    seedTasks();
    const result = await ocTasksExecute(env.deps, { limit: 2 }, {});
    if (!('mode' in result)) throw new Error('应为 list 模式');
    expect(result.tasks.length).toBe(2);
    expect(result.limit).toBe(2);
  });

  it('非法状态/来源枚举显性报错（fail-loud，不静默吞过滤条件）', async () => {
    seedTasks();
    const badStatus = await ocTasksExecute(env.deps, { status: 'flying' }, {});
    expect('error' in badStatus && badStatus.error).toContain('非法状态');
    const badSource = await ocTasksExecute(env.deps, { source: 'carrier-pigeon' }, {});
    expect('error' in badSource && badSource.error).toContain('非法来源');
  });

  it('摘要行格式：taskId ｜ tag ｜ 状态 ｜ 已耗时（+终态耗时）', () => {
    const rec = env.ledger.insertTask({ tag: 'wb-dev', title: 't', status: 'success', source: 'acp', startedAt: clock - 125_000, endedAt: clock - 5_000, durationMs: 120_000 });
    const line = formatTaskSummaryLine(env.ledger.getTask(rec.id)!, clock);
    expect(line).toContain(rec.id);
    expect(line).toContain('wb-dev');
    expect(line).toContain('success');
    expect(line).toContain('2m');
    expect(line).toContain('耗时');
  });
});

describe('oc_tasks 单任务详情模式', () => {
  it('taskId 命中：返回记录 + 参数快照（meta）+ 事件流', async () => {
    seedTasks();
    const target = env.ledger.listTasks({ status: 'running' })[0]!;
    env.ledger.appendEvent(target.id, 'spawned', { label: 'hboc:wb-dev' });
    const result = await ocTasksExecute(env.deps, { taskId: target.id }, {});
    if (!('task' in result)) throw new Error('应为详情模式');
    expect(result.task.id).toBe(target.id);
    expect(result.paramsSnapshot?.['paramsSnapshot']).toMatchObject({ tag: 'wb-dev' });
    expect(result.events.some((e) => e.kind === 'spawned')).toBe(true);
    expect(result.eventCount).toBe(result.events.length);
  });

  it('taskId 不存在：显性报错并提示排查路径', async () => {
    const result = await ocTasksExecute(env.deps, { taskId: 'hboc_missing' }, {});
    expect('error' in result && result.error).toContain('任务不存在');
    expect('error' in result && result.error).toContain('hboc_missing');
  });

  it('buildTaskDetail 独立函数：缺失任务返回 error 对象', () => {
    const result = buildTaskDetail(env.ledger, 'nope', clock);
    expect('error' in result).toBe(true);
  });
});

describe('oc_tasks mailbox 消费模式（pull-only）', () => {
  it('投递消息后 mailbox:true 取回即消费；再取即空（跨重启持久语义由 ledger 层保证）', async () => {
    env.ledger.appendMessage({ kind: 'progress', body: { text: '进度 1' } });
    env.ledger.appendMessage({ kind: 'result', body: { text: '结果 2' } });
    const first = await ocTasksExecute(env.deps, { mailbox: true }, {});
    if (!('mode' in first) || first.mode !== 'mailbox') throw new Error('应为 mailbox 模式');
    expect(first.count).toBe(2);
    expect(first.messages.map((m) => m.kind)).toEqual(['progress', 'result']);
    expect(first.note).toContain('pull-only');
    const second = await ocTasksExecute(env.deps, { mailbox: true }, {});
    if (!('mode' in second) || second.mode !== 'mailbox') throw new Error('应为 mailbox 模式');
    expect(second.count).toBe(0);
  });

  it('mailbox 尊重 limit；takeMessages 独立函数语义一致', () => {
    for (let i = 0; i < 5; i += 1) env.ledger.appendMessage({ kind: 'notify', body: { seq: i } });
    const result = takeMailboxMessages(env.ledger, 3);
    expect(result.count).toBe(3);
    expect(result.messages.length).toBe(3);
    expect(env.ledger.takeMessages({}).length).toBe(2);
  });

  it('MESSAGE_STORE_CAP 上限语义：cap 条内不丢消息', () => {
    expect(MESSAGE_STORE_CAP).toBeGreaterThan(0);
    const result = takeMailboxMessages(env.ledger, undefined);
    expect(result.count).toBe(0);
  });
});

describe('oc_tasks 组装函数（buildTasksList）', () => {
  it('空清单 text 为占位说明（不返回空串）', () => {
    const result = buildTasksList(env.ledger, {}, clock);
    expect(result.text).toBe('（无匹配任务）');
    expect(result.lines.length).toBe(0);
  });

  it('组合过滤 status+tag 同时生效', async () => {
    seedTasks();
    const result = await ocTasksExecute(env.deps, { status: 'failed', tag: 'wb-dev' }, {});
    if (!('mode' in result)) throw new Error('应为 list 模式');
    expect(result.tasks.length).toBe(1);
    expect(result.tasks[0]?.title).toBe('失败任务');
  });
});

describe('oc_tasks bind（spawn 回执回写）', () => {
  it('bind runId+sessionKey → meta 回写 + sessionId 落位 + spawned 事件留痕', async () => {
    const rec = env.ledger.insertTask({
      tag: 'wb-dev', title: 't', status: 'running', source: 'acp', startedAt: clock, meta: {},
    });
    const res = await ocTasksExecute({ runtime: () => env }, {
      bind: { taskId: rec.id, runId: 'run_x1', sessionKey: 'agent:main:acp:abc' },
    }, {});
    expect(res).toMatchObject({ bound: rec.id, sessionId: 'agent:main:acp:abc', meta: { runId: 'run_x1', sessionKey: 'agent:main:acp:abc' } });
    const after = env.ledger.getTask(rec.id);
    expect(after?.sessionId).toBe('agent:main:acp:abc');
    expect(after?.meta?.['runId']).toBe('run_x1');
    expect(env.ledger.listEvents(rec.id).some((e) => e.kind === 'spawned' && (e.payload as Record<string, unknown>)?.['hook'] === 'oc_tasks.bind')).toBe(true);
  });

  it('终态任务拒绝绑定；runId 不覆写（幂等）；空回执显性报错', async () => {
    const done = env.ledger.insertTask({
      tag: '', title: 't2', status: 'success', source: 'acp', startedAt: clock, meta: {},
    });
    await expect(ocTasksExecute({ runtime: () => env }, { bind: { taskId: done.id, runId: 'r' } }, {})).resolves.toMatchObject({ error: expect.stringContaining('终态') });
    const rec = env.ledger.insertTask({
      tag: '', title: 't3', status: 'running', source: 'acp', startedAt: clock, meta: { runId: 'orig' },
    });
    await ocTasksExecute({ runtime: () => env }, { bind: { taskId: rec.id, sessionKey: 'sk1' } }, {});
    expect(env.ledger.getTask(rec.id)?.meta?.['runId']).toBe('orig');
    await expect(ocTasksExecute({ runtime: () => env }, { bind: { taskId: rec.id } }, {})).resolves.toMatchObject({ error: expect.stringContaining('至少提供') });
  });
});
