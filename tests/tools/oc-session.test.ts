/**
 * tests/tools/oc-session.test.ts — oc_session 离线单测。
 * 覆盖：list/detail 读直通（project 过滤 + limit + 时间容错提取）、interrupt 写闸门、
 * archive 破坏性强制两段（affects 实拉将删清单；时间不可解析不进清单；token 逐个 DELETE；
 * 部分失败显性报错）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ARCHIVE_DEFAULT_OLDER_THAN_DAYS,
  extractSessionUpdatedAt,
  ocSessionExecute,
} from '../../src/tools/oc-session.js';
import { captureClient, type CapturedClient } from '../helpers/mock-client.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';

let env: TestRuntime;
let captured: CapturedClient;
let clock: number;

const HOUR = 3_600_000;
const DAY = 86_400_000;

beforeEach(() => {
  clock = 1_760_000_000_000;
  captured = captureClient(() => []);
  env = makeTestRuntime({ now: () => clock, mgmtDeps: { clientFactory: () => captured.client } });
});
afterEach(() => {
  env.ledger.close();
});

const SESSIONS = () => [
  { id: 's1', title: '新任务', time: { updatedAt: clock - HOUR }, projectID: 'p1' },
  { id: 's2', title: '旧任务', time: { updatedAt: clock - 40 * DAY }, projectID: 'p1' },
  { id: 's3', title: '无时间', projectID: 'p2' },
];

function mockStandard(deleteFails = false): void {
  const sessions = SESSIONS();
  captured = captureClient((call) => {
    if (call.method === 'GET' && call.url.endsWith('/api/session')) return sessions;
    if (call.method === 'GET' && call.url.endsWith('/api/session/s1')) return sessions[0];
    if (call.method === 'POST' && call.url.endsWith('/api/session/s1/interrupt')) return { ok: true };
    if (call.method === 'DELETE' && call.url.includes('/api/session/s2')) {
      return deleteFails ? new Response('boom', { status: 500 }) : { ok: true };
    }
    return {};
  });
}

describe('oc_session 读直通（list / detail）', () => {
  it('list：全量清单 + 行格式化；零台账写', async () => {
    mockStandard();
    const result = await ocSessionExecute(env.deps, {}, {});
    if (!('sessions' in result)) throw new Error('应为 list 结果');
    expect(result.count).toBe(3);
    expect(result.sessions.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
    expect(result.lines[0]).toContain('s1');
    expect(result.lines[0]).toContain('新任务');
    expect(result.lines[2]).toContain('时间未知');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('list：project 过滤 + limit 截断（total 保留）', async () => {
    mockStandard();
    const filtered = await ocSessionExecute(env.deps, { project: 'p1' }, {});
    if (!('sessions' in filtered)) throw new Error('应为 list 结果');
    expect(filtered.count).toBe(2);
    expect(filtered.total).toBe(2);
    const limited = await ocSessionExecute(env.deps, { project: 'p1', limit: 1 }, {});
    if (!('sessions' in limited)) throw new Error('应为 list 结果');
    expect(limited.count).toBe(1);
    expect(limited.total).toBe(2);
  });

  it('detail：按 sessionId 取详情', async () => {
    mockStandard();
    const result = await ocSessionExecute(env.deps, { action: 'detail', sessionId: 's1' }, {});
    if (!('session' in result)) throw new Error('应为 detail 结果');
    expect(result.sessionId).toBe('s1');
    expect(result.session.title).toBe('新任务');
  });

  it('detail 缺 sessionId 显性报错', async () => {
    const result = await ocSessionExecute(env.deps, { action: 'detail' }, {});
    expect('error' in result && result.error).toContain('sessionId');
  });
});

describe('extractSessionUpdatedAt（容错提取）', () => {
  it('epoch 数字 / ISO 字符串 / time.updatedAt 嵌套 / 缺失 → null', () => {
    expect(extractSessionUpdatedAt({ updatedAt: 123 })).toBe(123);
    expect(extractSessionUpdatedAt({ updatedAt: '2026-01-02T00:00:00.000Z' })).toBe(Date.parse('2026-01-02T00:00:00.000Z'));
    expect(extractSessionUpdatedAt({ time: { updatedAt: 456 } })).toBe(456);
    expect(extractSessionUpdatedAt({ createdAt: 789 })).toBe(789);
    expect(extractSessionUpdatedAt({ time: { createdAt: 111 } })).toBe(111);
    expect(extractSessionUpdatedAt({})).toBeNull();
    expect(extractSessionUpdatedAt({ updatedAt: 'not-a-date' })).toBeNull();
  });
});

describe('oc_session interrupt（写，需确认）', () => {
  it('首次挂起不发请求；token 执行 POST interrupt；卡 success', async () => {
    mockStandard();
    const first = await ocSessionExecute(env.deps, { action: 'interrupt', sessionId: 's1' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    expect(captured.calls.every((call) => call.method !== 'POST')).toBe(true);
    expect(env.ledger.getTask(first.cardId)?.tag).toBe('mgmt:session');

    const second = await ocSessionExecute(
      env.deps,
      { action: 'interrupt', sessionId: 's1', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    expect(captured.calls.find((call) => call.method === 'POST')?.url).toBe('http://127.0.0.1:4096/api/session/s1/interrupt');
    expect(env.ledger.getTask(first.cardId)?.status).toBe('success');
  });

  it("confirm:'auto'（非破坏性）直通执行；缺 sessionId 显性报错", async () => {
    mockStandard();
    const direct = await ocSessionExecute(env.deps, { action: 'interrupt', sessionId: 's1', confirm: 'auto' }, {});
    if (!('confirmed' in direct) || direct.confirmed !== true) throw new Error('auto 应直通');
    const missing = await ocSessionExecute(env.deps, { action: 'interrupt' }, {});
    expect('error' in missing && missing.error).toContain('sessionId');
  });
});

describe('oc_session archive（破坏性，强制两段式）', () => {
  it("confirm:'auto'（无 token）仍挂起；affects 实拉将删清单（旧会话在、新会话/无时间会话不在）", async () => {
    mockStandard();
    const result = await ocSessionExecute(env.deps, { action: 'archive', confirm: 'auto' }, {});
    if (!('pendingConfirm' in result) || result.pendingConfirm === undefined) throw new Error('破坏性即使 auto 也应挂起');
    const affects = result.pendingConfirm.affects.join(' ');
    expect(affects).toContain('s2');
    expect(affects).toContain('旧任务');
    expect(affects).not.toContain('s1');
    expect(affects).not.toContain('s3');
    expect(result.pendingConfirm.action).toContain(`> ${ARCHIVE_DEFAULT_OLDER_THAN_DAYS} 天`);
    expect(captured.calls.every((call) => call.method !== 'DELETE')).toBe(true);
    expect(env.ledger.getTask(result.cardId)?.meta?.['destructive']).toBe(true);
  });

  it('token 执行 → 逐个 DELETE；卡 success；olderThanDays 可调（60 天 → 空清单）', async () => {
    mockStandard();
    const first = await ocSessionExecute(env.deps, { action: 'archive' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    const second = await ocSessionExecute(
      env.deps,
      { action: 'archive', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    const deletes = captured.calls.filter((call) => call.method === 'DELETE');
    expect(deletes.map((call) => call.url)).toEqual(['http://127.0.0.1:4096/api/session/s2']);
    expect(second.deleted).toEqual([{ id: 's2' }]);
    expect(second.note !== undefined && (second.note as string).includes('删除 1 条')).toBe(true);
    expect(env.ledger.getTask(first.cardId)?.status).toBe('success');

    const empty = await ocSessionExecute(env.deps, { action: 'archive', olderThanDays: 60, confirm: 'auto' }, {});
    if (!('pendingConfirm' in empty) || empty.pendingConfirm === undefined) throw new Error('60 天档也应挂起');
    expect(empty.pendingConfirm.affects.join(' ')).toContain('无符合条件的会话');
  });

  it('DELETE 部分失败 → 显性报错（卡 failed）', async () => {
    mockStandard(true);
    const first = await ocSessionExecute(env.deps, { action: 'archive' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    const second = await ocSessionExecute(
      env.deps,
      { action: 'archive', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('error' in second) || typeof second.error !== 'string') throw new Error('应显性报错');
    expect(second.error).toContain('部分失败');
    expect(env.ledger.listTasks({ status: 'failed', source: 'mgmt' }).length).toBe(1);
  });
});
