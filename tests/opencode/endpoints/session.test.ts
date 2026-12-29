/**
 * tests/opencode/endpoints/session.test.ts — 会话域薄封装离线单测（mock fetch）。
 */

import { describe, expect, it } from 'vitest';
import { listSessions } from '../../../src/opencode/endpoints/session.js';
import {
  compactSession,
  createSession,
  forkSession,
  getSession,
  interruptSession,
  promptSession,
} from '../../../src/opencode/endpoints/session.js';
import { EndpointShapeError } from '../../../src/opencode/endpoints/shared.js';
import { captureClient } from '../../helpers/mock-client.js';

describe('opencode/endpoints/session — 会话域', () => {
  it('listSessions：GET /api/session + 数组归一化（id 提取）', async () => {
    const { client, calls } = captureClient(() => [{ id: 's1', title: '任务一' }, { id: 's2' }]);
    const sessions = await listSessions(client);
    expect(sessions.map((session) => session.id)).toEqual(['s1', 's2']);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/session');
  });

  it('listSessions：{sessions:[…]} 包裹形态归一化', async () => {
    const { client } = captureClient(() => ({ sessions: [{ id: 's1' }] }));
    const sessions = await listSessions(client);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe('s1');
  });

  it('listSessions：项缺 id → EndpointShapeError（形状漂移显性报错）', async () => {
    const { client } = captureClient(() => [{ title: 'no-id' }]);
    await expect(listSessions(client)).rejects.toBeInstanceOf(EndpointShapeError);
  });

  it('getSession：GET /api/session/{id} + 路径段编码', async () => {
    const { client, calls } = captureClient(() => ({ id: 'a/b c', title: 'x' }));
    const session = await getSession(client, 'a/b c');
    expect(session.id).toBe('a/b c');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/session/a%2Fb%20c');
  });

  it('createSession：POST /api/session，body 携带 parentID（续接）与 title', async () => {
    const { client, calls } = captureClient(() => ({ id: 's9' }));
    const session = await createSession(client, { parentID: 'p1', title: '续跑' });
    expect(session.id).toBe('s9');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/session');
    expect(calls[0]?.body).toEqual({ parentID: 'p1', title: '续跑' });
  });

  it('createSession：无参 body = {}', async () => {
    const { client, calls } = captureClient(() => ({ id: 's1' }));
    await createSession(client);
    expect(calls[0]?.body).toEqual({});
  });

  it('promptSession：POST /api/session/{id}/prompt，body 为 parts 文本段', async () => {
    const { client, calls } = captureClient(() => ({}));
    await promptSession(client, 's1', '继续任务');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/session/s1/prompt');
    expect(calls[0]?.body).toEqual({ parts: [{ type: 'text', text: '继续任务' }] });
  });

  it('forkSession：POST fork，message 有无两种 body', async () => {
    const withMessage = captureClient(() => ({ id: 'f1' }));
    await forkSession(withMessage.client, 's1', '分支起点');
    expect(withMessage.calls[0]?.url).toBe('http://127.0.0.1:4096/api/session/s1/fork');
    expect(withMessage.calls[0]?.body).toEqual({ message: '分支起点' });

    const withoutMessage = captureClient(() => ({ id: 'f2' }));
    await forkSession(withoutMessage.client, 's1');
    expect(withoutMessage.calls[0]?.body).toEqual({});
  });

  it('compactSession / interruptSession：POST 路径', async () => {
    const compact = captureClient(() => ({}));
    await compactSession(compact.client, 's1');
    expect(compact.calls[0]?.url).toBe('http://127.0.0.1:4096/api/session/s1/compact');

    const interrupt = captureClient(() => ({}));
    await interruptSession(interrupt.client, 's1');
    expect(interrupt.calls[0]?.url).toBe('http://127.0.0.1:4096/api/session/s1/interrupt');
    expect(interrupt.calls[0]?.method).toBe('POST');
  });
});
