/**
 * tests/tools/oc-service.test.ts — oc_service 离线单测。
 * 覆盖：health 读直通（HTTP 实测口径 + serve 不可用降级口径）、projects 读直通、
 * patch-project 写闸门、start CLI 直通、stop/restart 破坏性强制两段
 * （affects 实拉台账 running 任务数 + postProbe 探活复核 + CLI 超时显性失败）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ocServiceExecute } from '../../src/tools/oc-service.js';
import { captureClient, type CapturedClient } from '../helpers/mock-client.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';

let env: TestRuntime;
let captured: CapturedClient;
let cliCalls: Array<readonly string[]>;

beforeEach(() => {
  captured = captureClient(() => []);
  cliCalls = [];
  env = makeTestRuntime({
    mgmtDeps: {
      clientFactory: () => captured.client,
      runCli: async (args) => {
        cliCalls.push(args);
        return { code: 0, signal: null, stdout: `service ${args.join(' ')} ok`, stderr: '', timedOut: false, durationMs: 5 };
      },
    },
  });
});
afterEach(() => {
  env.ledger.close();
});

function mockStandard(): void {
  captured = captureClient((call) => {
    if (call.method === 'GET' && call.url.endsWith('/api/info')) return { version: '2.4.6' };
    if (call.method === 'GET' && call.url.endsWith('/api/project')) return [{ id: 'prj-1', path: '/work/x' }];
    if (call.method === 'PATCH' && call.url.endsWith('/api/project/prj-1')) return { ok: true };
    return {};
  });
}

describe('oc_service 读直通（health / projects）', () => {
  it('health：HTTP 200 + 版本返回 → healthy（03 §3.1 口径）；零台账写', async () => {
    mockStandard();
    const result = await ocServiceExecute(env.deps, {}, {});
    if (!('healthy' in result)) throw new Error('应为 health 结果');
    expect(result.healthy).toBe(true);
    expect(result.version).toBe('2.4.6');
    expect(result.serveUnavailable).toBe(false);
    expect(result.note).toContain('HTTP');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('health：网络不可达 → healthy:false + serveUnavailable:true（探活不抛，降级口径）', async () => {
    captured = captureClient(() => {
      throw new TypeError('fetch failed');
    });
    const result = await ocServiceExecute(env.deps, {}, {});
    if (!('healthy' in result)) throw new Error('应为 health 结果');
    expect(result.healthy).toBe(false);
    expect(result.serveUnavailable).toBe(true);
    expect(result.note).toContain('CLI');
  });

  it('projects：工作区注册清单（LaunchAgent 只查询不代管标注）', async () => {
    mockStandard();
    const result = await ocServiceExecute(env.deps, { action: 'projects' }, {});
    if (!('projects' in result)) throw new Error('应为 projects 结果');
    expect(result.count).toBe(1);
    expect(result.projects[0]?.id).toBe('prj-1');
    expect(result.note).toContain('LaunchAgent');
  });
});

describe('oc_service patch-project（写，需确认）', () => {
  it('缺 projectId / 空 patch 显性报错', async () => {
    mockStandard();
    const noId = await ocServiceExecute(env.deps, { action: 'patch-project', patch: { a: 1 } }, {});
    expect('error' in noId && noId.error).toContain('projectId');
    const noPatch = await ocServiceExecute(env.deps, { action: 'patch-project', projectId: 'prj-1' }, {});
    expect('error' in noPatch && noPatch.error).toContain('非空 patch');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('首挂起不发请求；token 执行 PATCH + 卡 success（tag mgmt:service）', async () => {
    mockStandard();
    const first = await ocServiceExecute(env.deps, { action: 'patch-project', projectId: 'prj-1', patch: { name: 'x' } }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    expect(captured.calls.every((call) => call.method !== 'PATCH')).toBe(true);

    const second = await ocServiceExecute(
      env.deps,
      { action: 'patch-project', projectId: 'prj-1', patch: { name: 'x' }, confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    const patchCall = captured.calls.find((call) => call.method === 'PATCH');
    expect(patchCall?.url).toBe('http://127.0.0.1:4096/api/project/prj-1');
    expect(patchCall?.body).toEqual({ name: 'x' });
    const card = env.ledger.getTask(first.cardId);
    expect(card?.status).toBe('success');
    expect(card?.tag).toBe('mgmt:service');
  });
});

describe('oc_service start（CLI，非破坏性）', () => {
  it("confirm:'auto' 直通执行 CLI service start；卡 success", async () => {
    const result = await ocServiceExecute(env.deps, { action: 'start', confirm: 'auto' }, {});
    if (!('confirmed' in result) || result.confirmed !== true) throw new Error('start auto 应直通');
    expect(cliCalls).toEqual([['service', 'start']]);
    expect(env.ledger.getTask(result.cardId)?.status).toBe('success');
    expect(env.ledger.getTask(result.cardId)?.tag).toBe('mgmt:service');
  });

  it('首挂起不执行 CLI；token 执行', async () => {
    const first = await ocServiceExecute(env.deps, { action: 'start' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    expect(cliCalls.length).toBe(0);
    const second = await ocServiceExecute(env.deps, { action: 'start', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken }, {});
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    expect(cliCalls).toEqual([['service', 'start']]);
  });
});

describe('oc_service stop / restart（破坏性，强制两段式）', () => {
  function insertRunningTask(): void {
    env.ledger.insertTask({
      tag: 'wb-dev',
      title: '在跑派单任务',
      status: 'running',
      source: 'acp',
      startedAt: env.now(),
    });
  }

  it("stop：confirm:'auto'（无 token）仍挂起；affects 实拉台账 running 任务数与清单", async () => {
    insertRunningTask();
    const result = await ocServiceExecute(env.deps, { action: 'stop', confirm: 'auto' }, {});
    if (!('pendingConfirm' in result) || result.pendingConfirm === undefined) throw new Error('破坏性即使 auto 也应挂起');
    const affects = result.pendingConfirm.affects.join(' ');
    expect(affects).toContain('台账 running 任务 1 个');
    expect(affects).toContain('在跑派单任务');
    expect(cliCalls.length).toBe(0);
    expect(env.ledger.getTask(result.cardId)?.meta?.['destructive']).toBe(true);
  });

  it('restart：token 执行 CLI + postProbe 探活复核通过（版本呈现）', async () => {
    mockStandard();
    insertRunningTask();
    const first = await ocServiceExecute(env.deps, { action: 'restart' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    const second = await ocServiceExecute(
      env.deps,
      { action: 'restart', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    expect(cliCalls).toEqual([['service', 'restart']]);
    expect((second.postProbe as { healthy: boolean }).healthy).toBe(true);
    expect((second.note as string).includes('探活复核通过') || (second.note as string).includes('2.4.6')).toBe(true);
    expect(env.ledger.getTask(first.cardId)?.status).toBe('success');
  });

  it('restart CLI 超时 → 显性报错（输出不完整不作成功结论；卡 failed）', async () => {
    mockStandard();
    const first = await ocServiceExecute(env.deps, { action: 'restart' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    env.mgmtDeps.runCli = async () => ({ code: null, signal: 'SIGTERM', stdout: 'partial', stderr: 'killed', timedOut: true, durationMs: 120_000 });
    const second = await ocServiceExecute(
      env.deps,
      { action: 'restart', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('error' in second) || typeof second.error !== 'string') throw new Error('应显性报错');
    expect(second.error).toContain('超时被终止');
    expect(env.ledger.listTasks({ status: 'failed', source: 'mgmt' }).length).toBe(1);
  });
});
