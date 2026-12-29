/**
 * tests/tools/oc-config.test.ts — oc_config 离线单测。
 * 覆盖：stripJsonc 纯函数（注释/尾逗号/字符串保留）、read 脱敏出口、write 五步写闸门
 * （含 ConfigWriteError → 卡 failed + 回滚提示）、drift 文件级漂移（JSONC 容错、
 * 叶子路径 diff、差异值脱敏、全局缺失/解析失败 fail-loud、registry cwd 兜底）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ocConfigExecute, stripJsonc } from '../../src/tools/oc-config.js';
import { parseTagRegistry } from '../../src/config/tags.js';
import { captureClient, type CapturedClient } from '../helpers/mock-client.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';

let env: TestRuntime;
let captured: CapturedClient;
let currentConfig: Record<string, unknown>;

beforeEach(() => {
  currentConfig = { model: 'old/model' };
  captured = captureClient(() => ({}));
  env = makeTestRuntime({ mgmtDeps: { clientFactory: () => captured.client } });
});
afterEach(() => {
  env.ledger.close();
});

function mockFiveStepWrite(): void {
  captured = captureClient((call) => {
    if (call.method === 'GET' && call.url.endsWith('/api/config')) return currentConfig;
    if (call.method === 'PATCH' && call.url.endsWith('/api/experimental/config')) {
      currentConfig = { ...currentConfig, ...(call.body as Record<string, unknown>) };
      return { ok: true };
    }
    if (call.method === 'POST' && call.url.endsWith('/api/location/reload')) return { reloaded: true };
    return {};
  });
}

describe('stripJsonc（JSONC 容错解析纯函数）', () => {
  it('去块注释/行注释/尾逗号后可 JSON.parse', () => {
    const parsed = JSON.parse(stripJsonc('{\n  /* 块注释 */ "a": 1, // 行注释\n  "b": 2,\n}')) as Record<string, number>;
    expect(parsed).toEqual({ a: 1, b: 2 });
    const nested = JSON.parse(stripJsonc('{"m": {"x": 1,}, "arr": [1, 2,],}')) as Record<string, unknown>;
    expect(nested).toEqual({ m: { x: 1 }, arr: [1, 2] });
  });

  it('字符串内的 // 与 /* 不误伤（URL/文本保留）', () => {
    const parsed = JSON.parse(stripJsonc('{"url": "http://x//y", "s": "a/*b", "c": "//d"}')) as Record<string, string>;
    expect(parsed['url']).toBe('http://x//y');
    expect(parsed['s']).toBe('a/*b');
    expect(parsed['c']).toBe('//d');
  });

  it('转义引号内的注释符号不误伤', () => {
    const parsed = JSON.parse(stripJsonc('{"t": "say \\"hi//\\""}')) as Record<string, string>;
    expect(parsed['t']).toBe('say "hi//"');
  });
});

describe('oc_config 读直通（read，脱敏出口）', () => {
  it('生效配置经 redactRecord 脱敏：凭证字段只留尾 4 位；零台账写', async () => {
    captured = captureClient(() => ({ model: 'm1', apiKey: 'sk-abcdef1234567890', token: 'tok-secret-4321' }));
    const result = await ocConfigExecute(env.deps, {}, {});
    if (!('config' in result)) throw new Error('应为 read 结果');
    const text = JSON.stringify(result.config);
    expect(text).toContain('****7890');
    expect(text).toContain('****4321');
    expect(text).not.toContain('sk-abcdef1234567890');
    expect(text).not.toContain('tok-secret-4321');
    expect(result.note).toContain('redactRecord');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });
});

describe('oc_config 写档（五步写，需确认）', () => {
  it('空 patch / 缺 patch 显性报错（拒绝空跑五步流程）', async () => {
    const empty = await ocConfigExecute(env.deps, { action: 'write', patch: {} }, {});
    expect('error' in empty && empty.error).toContain('非空 patch');
    const missing = await ocConfigExecute(env.deps, { action: 'write' }, {});
    expect('error' in missing && missing.error).toContain('patch');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('首挂起不写；token 执行五步写（PATCH + reload + 读回）+ 卡 success', async () => {
    mockFiveStepWrite();
    const first = await ocConfigExecute(env.deps, { action: 'write', patch: { model: 'p/new-model' } }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    expect(captured.calls.every((call) => call.method !== 'PATCH')).toBe(true);
    expect(env.ledger.getTask(first.cardId)?.tag).toBe('mgmt:config');

    const second = await ocConfigExecute(
      env.deps,
      { action: 'write', patch: { model: 'p/new-model' }, confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    const patchCall = captured.calls.find((call) => call.method === 'PATCH');
    expect(patchCall?.body).toEqual({ model: 'p/new-model' });
    expect(captured.calls.some((call) => call.method === 'POST' && call.url.endsWith('/api/location/reload'))).toBe(true);
    expect(second.backupPath).toContain('.bak.');
    expect(second.appliedLeafPaths).toEqual(['model']);
    expect(env.ledger.getTask(first.cardId)?.status).toBe('success');
  });

  it('五步写读回不符 → ConfigWriteError → 卡 failed + 回滚提示（fail-loud）', async () => {
    // PATCH 不生效：读回恒为旧值
    captured = captureClient((call) => {
      if (call.method === 'GET' && call.url.endsWith('/api/config')) return { model: 'old/model' };
      if (call.method === 'PATCH') return { ok: true };
      if (call.method === 'POST') return { reloaded: true };
      return {};
    });
    const result = await ocConfigExecute(env.deps, { action: 'write', patch: { model: 'p/new-model' }, confirm: 'auto' }, {});
    if (!('error' in result) || typeof result.error !== 'string') throw new Error('应显性报错');
    expect(result.error).toContain('回滚');
    expect(env.ledger.listTasks({ status: 'failed', source: 'mgmt' }).length).toBe(1);
  });
});

describe('oc_config drift（读直通，纯文件对比）', () => {
  function writeGlobalConfig(content: string): string {
    const globalPath = join(env.dir, 'global-opencode.jsonc');
    writeFileSync(globalPath, content, 'utf8');
    return globalPath;
  }

  function writeWorkspaceConfig(ws: string, content: string): void {
    mkdirSync(join(ws, '.opencode'), { recursive: true });
    writeFileSync(join(ws, '.opencode', 'opencode.jsonc'), content, 'utf8');
  }

  it('叶子路径 diff：全局 vs 工作区差异逐条呈现，差异值脱敏', async () => {
    const ws = env.dir;
    const globalPath = writeGlobalConfig(
      [
        '{',
        '  // 全局默认',
        '  "model": "global-model",',
        '  "mcp": { "a": 1, },',
        '  "apiKey": "sk-global-1234567890",',
        '}',
      ].join('\n'),
    );
    writeWorkspaceConfig(ws, '{\n  "model": "ws-model",\n  "mcp": { "a": 2 },\n  "wsOnly": true,\n}');
    const result = await ocConfigExecute(env.deps, { action: 'drift', workspaces: [ws], globalConfigPath: globalPath }, {});
    if (!('workspaces' in result)) throw new Error('应为 drift 结果（顶层含 workspaces 报告数组）');
    expect(result.global.status).toBe('ok');
    expect(result.workspaces[0]?.status).toBe('ok');
    const driftPaths = result.workspaces[0]?.drifts.map((d) => d.path) ?? [];
    expect(driftPaths).toContain('model');
    expect(driftPaths).toContain('mcp.a');
    expect(driftPaths).toContain('apiKey'); // 全局独有
    expect(driftPaths).toContain('wsOnly'); // 工作区独有
    expect(result.driftCount).toBe(4);
    const text = JSON.stringify(result);
    expect(text).toContain('****7890');
    expect(text).not.toContain('sk-global-1234567890');
    expect(env.ledger.listTasks({}).length).toBe(0);
    expect(captured.calls.length).toBe(0); // 纯文件只读，零 HTTP
  });

  it('全局缺失：显性说明可用 globalConfigPath 指定；工作区缺配置报告 missing', async () => {
    const ws = join(env.dir, 'empty-ws');
    mkdirSync(ws, { recursive: true });
    const result = await ocConfigExecute(
      env.deps,
      { action: 'drift', workspaces: [ws], globalConfigPath: join(env.dir, 'no-such-file.jsonc') },
      {},
    );
    if (!('global' in result)) throw new Error('应为 drift 结果');
    expect(result.global.status).toBe('missing');
    expect(result.global.error).toContain('globalConfigPath');
    expect(result.workspaces[0]?.status).toBe('missing');
    expect(result.workspaces[0]?.error).toContain('无 opencode.jsonc');
  });

  it('全局 JSONC 解析失败 → fail-loud（不静默兜底；diff 无基准）', async () => {
    const ws = env.dir;
    const globalPath = writeGlobalConfig('{ broken');
    writeWorkspaceConfig(ws, '{ "model": "w" }');
    const result = await ocConfigExecute(env.deps, { action: 'drift', workspaces: [ws], globalConfigPath: globalPath }, {});
    if (!('global' in result)) throw new Error('应为 drift 结果');
    expect(result.global.status).toBe('parse-error');
    expect(result.global.error).toContain('JSONC 解析失败');
    expect(result.notes.join(' ')).toContain('fail-loud');
  });

  it('缺 workspaces 且登记表 cwd 兜底（TEST_TAGS_YAML cwd；目标无配置 → missing 报告）', async () => {
    // makeTestRuntime 默认 registry 的 cwd = /tmp/wb-dev、/tmp/prod-ops（测试环境不存在其配置文件）
    const result = await ocConfigExecute(env.deps, { action: 'drift', globalConfigPath: join(env.dir, 'no-global.jsonc') }, {});
    if (!('workspaces' in result)) throw new Error('应为 drift 结果');
    expect(result.workspaces.map((w) => w.workspace)).toEqual(['/tmp/wb-dev', '/tmp/prod-ops']);
    expect(result.workspaces.every((w) => w.status === 'missing')).toBe(true);
  });

  it('缺 workspaces 且登记表无 cwd → 显性报错', async () => {
    const bare = makeTestRuntime({
      registry: parseTagRegistry('version: 1\ntags:\n  tag-a:\n    description: 无 cwd 标签\n    inherit: global\n    confirm: required\n'),
      mgmtDeps: { clientFactory: () => captured.client },
    });
    try {
      const result = await ocConfigExecute(bare.deps, { action: 'drift' }, {});
      expect('error' in result && result.error).toContain('workspaces');
    } finally {
      bare.ledger.close();
    }
  });
});
