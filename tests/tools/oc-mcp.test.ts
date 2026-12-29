/**
 * tests/tools/oc-mcp.test.ts — oc_mcp 离线单测。
 * 覆盖：list 读直通（不作健康结论标注）、connect 写闸门（experimental 标注）、
 * disconnect 破坏性强制两段（confirm:'auto' 仍挂起 + affects 实拉 + 盲删拒绝）、
 * config-add/config-remove 五步写（null 语义读回误报的只读复核闭环）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ocMcpExecute } from '../../src/tools/oc-mcp.js';
import { captureClient, type CapturedClient } from '../helpers/mock-client.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';

let env: TestRuntime;
let captured: CapturedClient;
let currentConfig: Record<string, unknown>;

beforeEach(() => {
  currentConfig = { mcp: { existing: { type: 'local' } } };
  captured = captureClient(() => ({}));
  env = makeTestRuntime({ mgmtDeps: { clientFactory: () => captured.client } });
});
afterEach(() => {
  env.ledger.close();
});

/** 常规 mock：/api/mcp 清单 + 五步写（GET config 合并 / PATCH / reload） */
function mockStandard(): void {
  captured = captureClient((call) => {
    if (call.method === 'GET' && call.url.endsWith('/api/mcp')) {
      return [{ name: 'kb-jarvis', status: 'connected' }, { name: 'search', connected: false }];
    }
    if (call.method === 'GET' && call.url.endsWith('/api/config')) return currentConfig;
    if (call.method === 'PATCH' && call.url.endsWith('/api/experimental/config')) {
      currentConfig = { ...currentConfig, ...(call.body as Record<string, unknown>) };
      return { ok: true };
    }
    if (call.method === 'POST' && call.url.endsWith('/api/location/reload')) return { reloaded: true };
    if (call.method === 'PUT' && call.url.includes('/api/experimental/mcp/')) return { connected: true };
    if (call.method === 'DELETE' && call.url.includes('/api/experimental/mcp/')) return { disconnected: true };
    return {};
  });
}

describe('oc_mcp 读直通（action:list 默认）', () => {
  it('清单 + 连接状态；标注 list 不作健康结论；零台账写', async () => {
    mockStandard();
    const result = await ocMcpExecute(env.deps, {}, {});
    if (!('servers' in result)) throw new Error('应为 list 结果');
    expect(result.servers.map((s) => s.name)).toEqual(['kb-jarvis', 'search']);
    expect(result.servers[0]?.status).toBe('connected');
    expect(result.servers[1]?.status).toBe('disconnected');
    expect(result.note).toContain('不作健康结论');
    expect(env.ledger.listTasks({}).length).toBe(0);
    expect(captured.calls.every((call) => call.method === 'GET')).toBe(true);
  });
});

describe('oc_mcp connect（写，需确认）', () => {
  it('首次挂起不发请求；auto 直通执行 PUT + experimental 标注 + 卡 success', async () => {
    mockStandard();
    const first = await ocMcpExecute(env.deps, { action: 'connect', server: 'kb-jarvis' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    expect(captured.calls.every((call) => call.method !== 'PUT')).toBe(true);

    const direct = await ocMcpExecute(env.deps, { action: 'connect', server: 'kb-jarvis', confirm: 'auto' }, {});
    if (!('confirmed' in direct) || direct.confirmed !== true) throw new Error('auto 应执行');
    expect(direct.experimental).toBe(true);
    expect(direct.connected).toBe('kb-jarvis');
    const putCall = captured.calls.find((call) => call.method === 'PUT');
    expect(putCall?.url).toBe('http://127.0.0.1:4096/api/experimental/mcp/kb-jarvis');
    expect(env.ledger.getTask(direct.cardId)?.status).toBe('success');
  });

  it('token 二次调用执行；缺 server 显性报错', async () => {
    mockStandard();
    const first = await ocMcpExecute(env.deps, { action: 'connect', server: 'kb-jarvis' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    const second = await ocMcpExecute(env.deps, { action: 'connect', server: 'kb-jarvis', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken }, {});
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    expect(env.ledger.getTask(first.cardId)?.status).toBe('success');

    const missing = await ocMcpExecute(env.deps, { action: 'connect' }, {});
    expect('error' in missing && missing.error).toContain('server 参数');
  });
});

describe('oc_mcp disconnect（破坏性，强制两段式）', () => {
  it("confirm:'auto'（无 token）仍强制挂起，affects 实拉 list 状态", async () => {
    mockStandard();
    const result = await ocMcpExecute(env.deps, { action: 'disconnect', server: 'search', confirm: 'auto' }, {});
    if (!('pendingConfirm' in result) || result.pendingConfirm === undefined) throw new Error('破坏性即使 auto 也应挂起');
    expect(result.pendingConfirm.affects.join(' ')).toContain('search');
    expect(result.pendingConfirm.affects.join(' ')).toContain('disconnected');
    expect(captured.calls.every((call) => call.method !== 'DELETE')).toBe(true);
    expect(env.ledger.getTask(result.cardId)?.meta?.['destructive']).toBe(true);
  });

  it('token 二次调用执行 DELETE；卡 success', async () => {
    mockStandard();
    const first = await ocMcpExecute(env.deps, { action: 'disconnect', server: 'kb-jarvis' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    const second = await ocMcpExecute(env.deps, { action: 'disconnect', server: 'kb-jarvis', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken }, {});
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    const deleteCall = captured.calls.find((call) => call.method === 'DELETE');
    expect(deleteCall?.url).toBe('http://127.0.0.1:4096/api/experimental/mcp/kb-jarvis');
    expect(env.ledger.getTask(first.cardId)?.status).toBe('success');
  });

  it('server 不在清单 → 拒绝盲删（fail-loud，列出现有 server）', async () => {
    mockStandard();
    const result = await ocMcpExecute(env.deps, { action: 'disconnect', server: 'ghost', confirm: 'auto' }, {});
    if (!('error' in result) || typeof result.error !== 'string') throw new Error('应显性报错');
    expect(result.error).toContain('不在清单中');
    expect(result.error).toContain('kb-jarvis');
    expect(env.ledger.listTasks({}).length).toBe(0); // 未落卡（前置读失败）
  });
});

describe('oc_mcp config-add / config-remove（五步写）', () => {
  it('config-add：auto 执行五步写 patch mcp 段 + 备份路径 + 卡 success', async () => {
    mockStandard();
    const result = await ocMcpExecute(
      env.deps,
      { action: 'config-add', server: 'new-srv', serverConfig: { type: 'remote', url: 'http://x' }, confirm: 'auto' },
      {},
    );
    if (!('confirmed' in result) || result.confirmed !== true) throw new Error('auto 应执行');
    const patchCall = captured.calls.find((call) => call.method === 'PATCH');
    expect(patchCall?.body).toEqual({ mcp: { 'new-srv': { type: 'remote', url: 'http://x' } } });
    expect(result.backupPath).toContain('.bak.');
    expect(currentConfig).toMatchObject({ mcp: { 'new-srv': { type: 'remote' } } });
    expect(env.ledger.getTask(result.cardId)?.status).toBe('success');
  });

  it('config-add 缺 serverConfig 显性报错', async () => {
    mockStandard();
    const missing = await ocMcpExecute(env.deps, { action: 'config-add', server: 'x' }, {});
    expect('error' in missing && missing.error).toContain('serverConfig');
  });

  it('config-remove：patch 置 null；服务端保留 null → 读回验证通过', async () => {
    mockStandard();
    const result = await ocMcpExecute(env.deps, { action: 'config-remove', server: 'existing', confirm: 'auto' }, {});
    if (!('confirmed' in result) || result.confirmed !== true) throw new Error('auto 应执行');
    expect(currentConfig).toMatchObject({ mcp: { existing: null } });
    expect(env.ledger.getTask(result.cardId)?.status).toBe('success');
  });

  it('config-remove：服务端把 null 解释为删除键 → 读回误报被只读复核闭环（移除生效）', async () => {
    captured = captureClient((call) => {
      if (call.method === 'GET' && call.url.endsWith('/api/config')) {
        // 首次（五步读/读回前）仍带 existing；PATCH 后键被服务端删除
        return call.method === 'GET' && captured.calls.some((c) => c.method === 'PATCH')
          ? { mcp: {} }
          : currentConfig;
      }
      if (call.method === 'PATCH') return { ok: true };
      if (call.method === 'POST') return { reloaded: true };
      return {};
    });
    const result = await ocMcpExecute(env.deps, { action: 'config-remove', server: 'existing', confirm: 'auto' }, {});
    if (!('confirmed' in result) || result.confirmed !== true) throw new Error('复核闭环应按成功收口');
    expect(typeof result.note).toBe('string');
    expect(result.note as string).toContain('删除键');
    expect(result.note as string).toContain('移除生效');
    expect(env.ledger.getTask(result.cardId)?.status).toBe('success');
  });
});
