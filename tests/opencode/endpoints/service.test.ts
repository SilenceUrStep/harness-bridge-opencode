/**
 * tests/opencode/endpoints/service+experimental.test.ts — 服务域与 experimental 占位域离线单测。
 */

import { describe, expect, it } from 'vitest';
import {
  extractServiceVersion,
  getServiceInfo,
  listProjects,
  patchProject,
} from '../../../src/opencode/endpoints/service.js';
import {
  createAutomation,
  createWorktree,
  deleteWorktree,
  listAutomations,
  listMachines,
  listWorktrees,
  pauseAutomation,
  refreshWorktrees,
  resumeAutomation,
  runAutomation,
} from '../../../src/opencode/endpoints/experimental.js';
import { captureClient } from '../../helpers/mock-client.js';

describe('opencode/endpoints/service — 服务进程域', () => {
  it('getServiceInfo：GET /api/info（探活数据源）', async () => {
    const { client, calls } = captureClient(() => ({ name: 'opencode', version: '2.4.5' }));
    const info = await getServiceInfo(client);
    expect(info).toEqual({ name: 'opencode', version: '2.4.5' });
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/info');
  });

  it('extractServiceVersion：顶层 / info 嵌套 / opencode 嵌套 / 缺失', () => {
    expect(extractServiceVersion({ version: ' 2.4.5 ' })).toBe('2.4.5');
    expect(extractServiceVersion({ info: { version: '2.4.5' } })).toBe('2.4.5');
    expect(extractServiceVersion({ opencode: { version: '2.4.5' } })).toBe('2.4.5');
    expect(extractServiceVersion({ unrelated: true })).toBeNull();
    expect(extractServiceVersion('string')).toBeNull();
  });

  it('listProjects：GET /api/project（工作区注册清单）', async () => {
    const { client, calls } = captureClient(() => [{ id: 'p1', path: '/ws' }]);
    const projects = await listProjects(client);
    expect(projects[0]?.id).toBe('p1');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/project');
  });

  it('patchProject：PATCH /api/project/{id}', async () => {
    const { client, calls } = captureClient(() => ({ id: 'p1' }));
    await patchProject(client, 'p/1', { name: 'ws-a' });
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/project/p%2F1');
    expect(calls[0]?.body).toEqual({ name: 'ws-a' });
  });
});

describe('opencode/endpoints/experimental — 占位域（结果一律标注不稳，坑防御 #8）', () => {
  it('listAutomations：GET /api/experimental/automation + experimental 标注', async () => {
    const { client, calls } = captureClient(() => [{ id: 'a1' }]);
    const result = await listAutomations(client);
    expect(result.experimental).toBe(true);
    expect(result.data).toEqual([{ id: 'a1' }]);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/experimental/automation');
  });

  it('createAutomation：POST + body 透传', async () => {
    const { client, calls } = captureClient(() => ({ id: 'a1' }));
    await createAutomation(client, { cron: '0 21 * * *' });
    expect(calls[0]?.body).toEqual({ cron: '0 21 * * *' });
  });

  it('automation run/pause/resume：POST /{id}/<action> + id 编码', async () => {
    const run = captureClient(() => ({}));
    await runAutomation(run.client, 'a/1');
    expect(run.calls[0]?.url).toBe('http://127.0.0.1:4096/api/experimental/automation/a%2F1/run');

    const pause = captureClient(() => ({}));
    await pauseAutomation(pause.client, 'a1');
    expect(pause.calls[0]?.url).toBe('http://127.0.0.1:4096/api/experimental/automation/a1/pause');

    const resume = captureClient(() => ({}));
    await resumeAutomation(resume.client, 'a1');
    expect(resume.calls[0]?.url).toBe('http://127.0.0.1:4096/api/experimental/automation/a1/resume');
  });

  it('listMachines：GET /api/experimental/machine', async () => {
    const { client, calls } = captureClient(() => []);
    const result = await listMachines(client);
    expect(result.data).toEqual([]);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/experimental/machine');
  });

  it('worktree 清单/创建/刷新：GET、POST /api/worktree、POST /refresh', async () => {
    const list = captureClient(() => [{ id: 'w1' }]);
    await listWorktrees(list.client);
    expect(list.calls[0]?.url).toBe('http://127.0.0.1:4096/api/worktree');

    const create = captureClient(() => ({ id: 'w1' }));
    await createWorktree(create.client, { name: 'task-x' });
    expect(create.calls[0]?.body).toEqual({ name: 'task-x' });

    const refresh = captureClient(() => ({}));
    await refreshWorktrees(refresh.client);
    expect(refresh.calls[0]?.url).toBe('http://127.0.0.1:4096/api/worktree/refresh');
  });

  it('deleteWorktree：DELETE + 破坏性确认提示进 note', async () => {
    const { client, calls } = captureClient(() => ({ ok: true }));
    const result = await deleteWorktree(client, 'w/1');
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/worktree/w%2F1');
    expect(result.note).toContain('破坏性');
    expect(result.note).toContain('确认');
  });

  it('experimental 清单响应形状漂移 → 显性报错（不静默）', async () => {
    const { client } = captureClient(() => 'not-a-list');
    await expect(listWorktrees(client)).rejects.toBeInstanceOf(Error);
  });
});
