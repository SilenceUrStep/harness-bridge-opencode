/**
 * tests/tools/oc-status.test.ts — oc_status 双档离线单测（快照零副作用 / probe 刷缓存）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDiskView,
  buildMcpViews,
  buildServeView,
  buildSnapshot,
  countActiveTasks,
  extractDefaultModel,
  extractMcpListStatus,
  ocStatusExecute,
  probeTier,
} from '../../src/tools/oc-status.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';
import type { OpencodeClient } from '../../src/opencode/client.js';
import type { McpProbeResult, ServeProbeResult } from '../../src/opencode/health.js';

let env: TestRuntime;
let clock: number;

beforeEach(() => {
  clock = 1_700_000_000_000;
  env = makeTestRuntime({ now: () => clock });
});
afterEach(() => {
  env.ledger.close();
});

/** 假 client（快照档绝不触网：clientFactory 抛错即证明未被调用） */
function fakeClient(overrides: {
  probe?: Partial<ServeProbeResult>;
  config?: unknown;
  mcpServers?: Array<Record<string, unknown>>;
  mcpError?: Error;
}): OpencodeClient {
  const probe: ServeProbeResult = {
    healthy: true, version: '1.2.3', latencyMs: 12, checkedAt: clock, reason: 'probe ok',
    ...overrides.probe,
  };
  return {
    get: vi.fn(async (path: string) => {
      if (path.includes('/info')) return probe;
      if (path.includes('/config')) return overrides.config ?? { model: 'glm-5.3-flash' };
      if (path.includes('/mcp')) {
        if (overrides.mcpError) throw overrides.mcpError;
        return overrides.mcpServers ?? [];
      }
      throw new Error(`unexpected GET ${path}`);
    }),
  } as unknown as OpencodeClient;
}

describe('oc_status 快照档（默认，零副作用）', () => {
  it('快照档聚合台账 + 缓存：serve unknown / model null / tasks 计数', async () => {
    env.ledger.insertTask({ tag: 'wb-dev', title: 'r', status: 'running', source: 'acp', startedAt: clock });
    env.ledger.insertTask({ tag: 'wb-dev', title: 'p', status: 'pending-confirm', source: 'acp' });
    const snap = await ocStatusExecute(env.deps, {}, {});
    expect(snap.tier).toBe('snapshot');
    expect(snap.serve.status).toBe('unknown');
    expect(snap.serve.source).toBe('none');
    expect(snap.serve.reason).toContain('快照档');
    expect(snap.defaultModel.model).toBeNull();
    expect(snap.tasks).toEqual({ running: 1, pendingConfirm: 1 });
    expect(snap.disk.ledgerBytes).toBeGreaterThanOrEqual(0);
    expect(snap.disk.dataDir).toContain('ledger.db');
  });

  it('快照档零副作用：缓存空时 clientFactory 不被调用（注入即抛错）', async () => {
    const snap = await buildSnapshot(env.deps, {}, 'snapshot');
    expect(snap.serve.status).toBe('unknown');
    expect(snap.mcp.servers.length).toBe(0);
    expect(snap.mcp.note).toContain('未采集清单');
  });

  it('快照档读缓存：probe 档写入后快照可见（serve healthy + 版本）', async () => {
    env.statusDeps.serveCache.set({ probe: { healthy: true, version: '9.9.9', latencyMs: 5, checkedAt: clock, reason: 'cached' } });
    env.statusDeps.defaultModelCache.set({ model: 'cached-model', checkedAt: clock });
    const snap = await ocStatusExecute(env.deps, {}, {});
    expect(snap.serve.status).toBe('healthy');
    expect(snap.serve.version).toBe('9.9.9');
    expect(snap.serve.source).toBe('cache');
    expect(snap.defaultModel.model).toBe('cached-model');
  });

  it('MCP list 缓存命中：resolveMcpHealth 给 list-only 结论（reliable=false，坑防御 #1）', async () => {
    env.statusDeps.mcpListCache.set({
      servers: [{ name: 'fs-server', raw: { status: 'connected' } }],
      error: null,
      checkedAt: clock,
    });
    const snap = await ocStatusExecute(env.deps, {}, {});
    expect(snap.mcp.servers.length).toBe(1);
    const view = snap.mcp.servers[0]!;
    expect(view.name).toBe('fs-server');
    expect(view.basis).toBe('list-only');
    expect(view.reliable).toBe(false); // list 状态不作健康结论
    expect(snap.mcp.note).toContain('实调');
  });

  it('MCP list 采集失败的负缓存条目：快照档可见错误原因', async () => {
    env.statusDeps.mcpListCache.set({ servers: [], error: 'ECONNREFUSED', checkedAt: clock });
    const snap = await ocStatusExecute(env.deps, {}, {});
    expect(snap.mcp.note).toContain('ECONNREFUSED');
  });

  it('TTL 过期：过期缓存不再被快照读取（惰性淘汰）', async () => {
    let t = clock;
    const moving = makeTestRuntime({ now: () => t });
    try {
      moving.statusDeps.serveCache.set({ probe: { healthy: true, version: '1', latencyMs: 1, checkedAt: t, reason: '' } });
      t += 601_000; // 越过 600s TTL
      const snap = await buildSnapshot(moving.deps, {}, 'snapshot');
      expect(snap.serve.status).toBe('unknown');
    } finally {
      moving.ledger.close();
    }
  });
});

describe('oc_status probe 档（真跑探活 + 刷缓存）', () => {
  it('probe:true 真跑 serve 探活 + 默认模型 + MCP list，并刷新缓存', async () => {
    env.statusDeps.clientFactory = () => fakeClient({
      config: { model: 'glm-5.3-flash' },
      mcpServers: [{ name: 'git-server', status: 'connected' }],
    });
    const snap = await probeTier(env.deps, {});
    expect(snap.tier).toBe('probe');
    expect(snap.serve.status).toBe('healthy');
    expect(snap.serve.source).toBe('probe');
    expect(snap.defaultModel.model).toBe('glm-5.3-flash');
    expect(snap.mcp.servers[0]?.name).toBe('git-server');
    // 刷新缓存：随后快照档可见
    const later = await buildSnapshot(env.deps, {}, 'snapshot');
    expect(later.serve.version).toBe('1.2.3');
    expect(later.defaultModel.model).toBe('glm-5.3-flash');
  });

  it('probe 档 MCP 实调通道未接线：显性标注 reliable=false（不做虚假健康结论）', async () => {
    env.statusDeps.clientFactory = () => fakeClient({ mcpServers: [{ name: 'x', status: 'connected' }] });
    const snap = await probeTier(env.deps, {});
    expect(snap.notes.join(' ')).toContain('实调通道未接线');
    expect(snap.mcp.servers[0]?.basis).toBe('list-only');
    expect(snap.mcp.servers[0]?.reliable).toBe(false);
  });

  it('probe 档 MCP 实调通道注入：真跑结论 reliable=true（basis=real-run）', async () => {
    env.statusDeps.clientFactory = () => fakeClient({ mcpServers: [{ name: 'ok-server', status: 'connected' }] });
    const probeResult: McpProbeResult = { server: 'ok-server', tool: 't', healthy: true, source: 'real-run', error: null, checkedAt: clock };
    env.statusDeps.mcpProbe = async () => probeResult;
    const snap = await probeTier(env.deps, {});
    expect(snap.mcp.servers[0]?.healthy).toBe(true);
    expect(snap.mcp.servers[0]?.reliable).toBe(true);
    expect(snap.mcp.servers[0]?.basis).toBe('real-run');
  });

  it('probe 档 serve 探活异常：probeServe 内部捕获返回 unhealthy 结论（降级不崩，其余档位照常）', async () => {
    const client = {
      get: vi.fn(async (path: string) => {
        if (path.includes('/info')) throw new Error('ECONNREFUSED');
        if (path.includes('/config')) return { model: 'm' };
        return [];
      }),
    } as unknown as OpencodeClient;
    env.statusDeps.clientFactory = () => client;
    const snap = await probeTier(env.deps, {});
    expect(snap.serve.status).toBe('unhealthy'); // 探活结论落缓存而非抛出
    expect(snap.serve.reason).toContain('serve HTTP 层异常');
    expect(snap.defaultModel.model).toBe('m'); // 其余档位照常采集
  });

  it('probe 档 clientFactory 构造失败：显性 note + 降级为缓存快照（不抛出）', async () => {
    env.statusDeps.clientFactory = () => {
      throw new Error('凭证缺失');
    };
    const snap = await probeTier(env.deps, {});
    expect(snap.notes.join(' ')).toContain('凭证缺失');
    expect(snap.tier).toBe('probe');
    expect(snap.serve.status).toBe('unknown');
  });

  it('probe 档 MCP list 失败：落负缓存条目，快照档可见', async () => {
    env.statusDeps.clientFactory = () => fakeClient({ mcpError: new Error('mcp 端点 404') });
    await probeTier(env.deps, {});
    const entry = env.statusDeps.mcpListCache.get();
    expect(entry?.error).toContain('404');
    const snap = await buildSnapshot(env.deps, {}, 'snapshot');
    expect(snap.mcp.note).toContain('404');
  });
});

describe('oc_status 纯函数（提取/视图构建）', () => {
  it('extractDefaultModel：顶层 model / defaultModel 字段容错；非对象/null 返回 null', () => {
    expect(extractDefaultModel({ model: ' a/b ' })).toBe('a/b');
    expect(extractDefaultModel({ defaultModel: 'x' })).toBe('x');
    expect(extractDefaultModel({ model: '' })).toBeNull();
    expect(extractDefaultModel(null)).toBeNull();
    expect(extractDefaultModel('str')).toBeNull();
    expect(extractDefaultModel({})).toBeNull();
  });

  it('extractMcpListStatus：status 字段 / connected 布尔容错；未知形态 null', () => {
    expect(extractMcpListStatus({ status: 'connected' })).toBe('connected');
    expect(extractMcpListStatus({ connected: true })).toBe('connected');
    expect(extractMcpListStatus({ connected: false })).toBe('disconnected');
    expect(extractMcpListStatus({})).toBeNull();
    expect(extractMcpListStatus({ status: 42 })).toBeNull();
  });

  it('buildServeView：null probe → unknown + 档位说明；有 probe → 映射健康字段', () => {
    const none = buildServeView(null, 'snapshot');
    expect(none.status).toBe('unknown');
    expect(none.reason).toContain('快照档');
    const view = buildServeView({ healthy: false, version: null, latencyMs: null, checkedAt: clock, reason: 'refused' }, 'probe');
    expect(view.status).toBe('unhealthy');
    expect(view.source).toBe('probe');
    expect(view.reason).toBe('refused');
  });

  it('buildMcpViews：空清单 → 空数组；有清单逐条给结论（list 状态仅观察，basis=list-only）', () => {
    expect(buildMcpViews(null, () => null).servers.length).toBe(0);
    const views = buildMcpViews([{ name: 'a', raw: { status: 'connected' } }], () => null).servers;
    expect(views[0]?.name).toBe('a');
    expect(views[0]?.basis).toBe('list-only');
    // list 状态与实调均缺 → basis=none（不可判定）
    expect(buildMcpViews([{ name: 'b', raw: {} }], () => null).servers[0]?.basis).toBe('none');
  });

  it('buildDiskView：ledger.db / -wal / -shm 三件套统计；缺失文件按 0', () => {
    const view = buildDiskView(env.ledgerDbPath);
    expect(view.totalBytes).toBe(view.ledgerBytes + view.walBytes);
    expect(view.ledgerBytes).toBeGreaterThan(0); // 建表后的 db 至少有页
    expect(view.dataDir).toContain('ledger.db');
  });

  it('countActiveTasks：running/pending-confirm 计数', () => {
    env.ledger.insertTask({ tag: 't', title: 'x', status: 'running', source: 'acp', startedAt: clock });
    env.ledger.insertTask({ tag: 't', title: 'y', status: 'running', source: 'acp', startedAt: clock });
    expect(countActiveTasks(env.ledger)).toEqual({ running: 2, pendingConfirm: 0 });
  });
});
