/**
 * tests/tools/oc-plugin.test.ts — oc_plugin 离线单测。
 * 覆盖：list/check 读直通、update 写闸门 + bin 自检提示（坑防御 #2）、
 * remove 破坏性强制两段（affects 实拉插件名+版本 + 盲删拒绝）+ CLI 执行 + bin 自检。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ocPluginExecute, extractPluginVersion } from '../../src/tools/oc-plugin.js';
import { captureClient, type CapturedClient } from '../helpers/mock-client.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';
import type { BinVerifyResult } from '../../src/opencode/pitfalls.js';

let env: TestRuntime;
let captured: CapturedClient;
let cliCalls: Array<readonly string[]>;
let binResult: BinVerifyResult;

beforeEach(() => {
  captured = captureClient(() => []);
  cliCalls = [];
  binResult = { ok: true, binPath: '/usr/local/bin/opencode', version: '2.4.5', error: null, checks: { which: true, version: true } };
  env = makeTestRuntime({
    mgmtDeps: {
      clientFactory: () => captured.client,
      runCli: async (args) => {
        cliCalls.push(args);
        return { code: 0, signal: null, stdout: 'removed', stderr: '', timedOut: false, durationMs: 5 };
      },
      verifyBin: async () => binResult,
    },
  });
});
afterEach(() => {
  env.ledger.close();
});

const PLUGINS = [
  { name: 'openclaw-plugin-harness-bridge', version: '0.4.2', enabled: true },
  { name: 'acpx', version: '1.2.0' },
];

function mockStandard(): void {
  captured = captureClient((call) => {
    if (call.method === 'GET' && call.url.endsWith('/api/plugin')) return PLUGINS;
    if (call.method === 'POST' && call.url.endsWith('/api/plugin/check')) return { updates: [] };
    if (call.method === 'POST' && call.url.endsWith('/api/plugin/update')) return { updated: true };
    return {};
  });
}

describe('oc_plugin 读直通（list / check）', () => {
  it('list：插件名+版本提取；零台账写', async () => {
    mockStandard();
    const result = await ocPluginExecute(env.deps, {}, {});
    if (!('plugins' in result)) throw new Error('应为 list 结果');
    expect(result.plugins.map((p) => `${p.name}@${p.version}`)).toEqual([
      'openclaw-plugin-harness-bridge@0.4.2',
      'acpx@1.2.0',
    ]);
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('check：更新检查直通（POST 无状态写入）', async () => {
    mockStandard();
    const result = await ocPluginExecute(env.deps, { action: 'check' }, {});
    if (!('data' in result)) throw new Error('应为 check 结果');
    expect(result.data).toEqual({ updates: [] });
    expect(env.ledger.listTasks({}).length).toBe(0);
  });
});

describe('oc_plugin update（写，需确认 + bin 自检）', () => {
  it('首次挂起不执行；auto 直通执行 POST update + binCheck 通过', async () => {
    mockStandard();
    const first = await ocPluginExecute(env.deps, { action: 'update', plugins: ['acpx'] }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    expect(captured.calls.every((call) => call.method !== 'POST' || !call.url.endsWith('/api/plugin/update'))).toBe(true);

    const direct = await ocPluginExecute(env.deps, { action: 'update', plugins: ['acpx'], confirm: 'auto' }, {});
    if (!('confirmed' in direct) || direct.confirmed !== true) throw new Error('auto 应执行');
    expect(direct.updated).toEqual(['acpx']);
    expect((direct.binCheck as BinVerifyResult).ok).toBe(true);
    expect(env.ledger.getTask(direct.cardId)?.status).toBe('success');
  });

  it('bin 自检失败 → 结果带坑防御 #2 告警（更新本体成功、卡 success 但告警显性）', async () => {
    mockStandard();
    binResult = { ok: false, binPath: null, version: null, error: 'which opencode 未解析到可执行文件', checks: { which: false, version: false } };
    const result = await ocPluginExecute(env.deps, { action: 'update', confirm: 'auto' }, {});
    if (!('confirmed' in result) || result.confirmed !== true) throw new Error('auto 应执行');
    expect((result.note as string)).toContain('坑防御 #2');
    expect(env.ledger.getTask(result.cardId)?.status).toBe('success');
  });
});

describe('oc_plugin remove（破坏性，强制两段式）', () => {
  it("confirm:'auto'（无 token）仍挂起；affects 实拉插件名+版本清单", async () => {
    mockStandard();
    const result = await ocPluginExecute(env.deps, { action: 'remove', plugins: ['acpx'], confirm: 'auto' }, {});
    if (!('pendingConfirm' in result) || result.pendingConfirm === undefined) throw new Error('破坏性即使 auto 也应挂起');
    expect(result.pendingConfirm.affects.join(' ')).toContain('acpx@1.2.0');
    expect(cliCalls.length).toBe(0); // 未确认不执行 CLI
    expect(env.ledger.getTask(result.cardId)?.meta?.['destructive']).toBe(true);
  });

  it('token 二次调用 → CLI plugin remove + bin 自检；卡 success', async () => {
    mockStandard();
    const first = await ocPluginExecute(env.deps, { action: 'remove', plugins: ['acpx'] }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    const second = await ocPluginExecute(
      env.deps,
      { action: 'remove', plugins: ['acpx'], confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    expect(cliCalls).toEqual([['plugin', 'remove', 'acpx']]);
    expect((second.binCheck as BinVerifyResult).ok).toBe(true);
    expect(env.ledger.getTask(first.cardId)?.status).toBe('success');
  });

  it('插件不在清单 → 拒绝盲删（列出现有）；remove 缺 plugins → 显性报错', async () => {
    mockStandard();
    const ghost = await ocPluginExecute(env.deps, { action: 'remove', plugins: ['ghost'], confirm: 'auto' }, {});
    if (!('error' in ghost) || typeof ghost.error !== 'string') throw new Error('应显性报错');
    expect(ghost.error).toContain('不在清单中');
    expect(ghost.error).toContain('acpx');

    const missing = await ocPluginExecute(env.deps, { action: 'remove' }, {});
    expect('error' in missing && missing.error).toContain('plugins 参数');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('CLI 非零退出 → 部分失败显性报错（卡 failed）', async () => {
    mockStandard();
    const first = await ocPluginExecute(env.deps, { action: 'remove', plugins: ['acpx'] }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending');
    env.mgmtDeps.runCli = async () => ({ code: 1, signal: null, stdout: '', stderr: 'npm error', timedOut: false, durationMs: 5 });
    const result = await ocPluginExecute(
      env.deps,
      { action: 'remove', plugins: ['acpx'], confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('error' in result) || typeof result.error !== 'string') throw new Error('应显性报错');
    expect(result.error).toContain('部分失败');
    expect(env.ledger.listTasks({ status: 'failed', source: 'mgmt' }).length).toBe(1);
  });
});

describe('extractPluginVersion / 元数据', () => {
  it('版本容错提取（顶层 → package.version → 未知）', () => {
    expect(extractPluginVersion({ version: '1.0' })).toBe('1.0');
    expect(extractPluginVersion({ package: { version: '2.0' } })).toBe('2.0');
    expect(extractPluginVersion({})).toBe('(版本未知)');
  });
});
