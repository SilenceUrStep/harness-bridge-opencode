/**
 * tests/opencode/health.test.ts — 真跑探活离线单测（mock fetch + 注入 invoker，不访问真实 serve/MCP）。
 */

import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  McpProbeCache,
  McpProbeInputError,
  MCP_PROBE_TTL_MS,
  parseVersion,
  probeMcpTool,
  probeServe,
  versionAtLeast,
  type McpToolInvoker,
} from '../../src/opencode/health.js';
import { captureClient, jsonResponse } from '../helpers/mock-client.js';
import type { OpencodeClient } from '../../src/opencode/client.js';

describe('opencode/health — 版本比较（纯函数）', () => {
  it('parseVersion：v 前缀、缺省段、后缀剥离、不可解析', () => {
    expect(parseVersion('v2.4.5')).toEqual([2, 4, 5]);
    expect(parseVersion('2.4')).toEqual([2, 4, 0]);
    expect(parseVersion('2.4.5-beta.1')).toEqual([2, 4, 5]);
    expect(parseVersion('2.4.5+build')).toEqual([2, 4, 5]);
    expect(parseVersion('unknown')).toBeNull();
  });

  it('compareVersions：逐段比较', () => {
    expect(compareVersions('2.4.5', '2.4.5')).toBe(0);
    expect(compareVersions('2.5.0', '2.4.9')).toBe(1);
    expect(compareVersions('2.3.9', '2.4.0')).toBe(-1);
    expect(compareVersions('v2.4.5', '2.4.5')).toBe(0);
    expect(() => compareVersions('x', '2.0.0')).toThrow();
  });

  it('versionAtLeast：兼容判定 + 不可解析返回 null（不瞎判）', () => {
    expect(versionAtLeast('2.4.5', '2.4.0')).toBe(true);
    expect(versionAtLeast('2.3.9', '2.4.0')).toBe(false);
    expect(versionAtLeast('bad', '2.0.0')).toBeNull();
  });
});

describe('opencode/health — probeServe（HTTP 实测：200 + 版本返回才判健康）', () => {
  function serveClient(handler: (call: { method: string; url: string }) => unknown): OpencodeClient {
    return captureClient(handler).client;
  }

  it('健康：HTTP 200 + /api/info 版本返回', async () => {
    const client = serveClient(() => ({ version: '2.4.5' }));
    const result = await probeServe(client);
    expect(result.healthy).toBe(true);
    expect(result.version).toBe('2.4.5');
    expect(result.serveUnavailable).toBe(false);
    expect(result.latencyMs).not.toBeNull();
    expect(result.reason).toContain('200');
  });

  it('HTTP 200 但无版本 → 不健康（版本返回是健康判定的一半）', async () => {
    const client = serveClient(() => ({ uptime: 123 }));
    const result = await probeServe(client);
    expect(result.healthy).toBe(false);
    expect(result.version).toBeNull();
    expect(result.reason).toContain('版本');
  });

  it('期望版本满足 → versionMatch true；低于期望 → 不健康', async () => {
    const ok = await probeServe(serveClient(() => ({ version: '2.4.5' })), { expectedVersion: '2.4.0' });
    expect(ok.healthy).toBe(true);
    expect(ok.versionMatch).toBe(true);

    const bad = await probeServe(serveClient(() => ({ version: '2.3.9' })), { expectedVersion: '2.4.0' });
    expect(bad.healthy).toBe(false);
    expect(bad.versionMatch).toBe(false);
    expect(bad.reason).toContain('低于期望');
  });

  it('网络不可达 → serveUnavailable=true（降级判定挂点）+ transportError 留痕', async () => {
    const client = captureClient(() => {
      throw new TypeError('fetch failed');
    }).client;
    const result = await probeServe(client);
    expect(result.healthy).toBe(false);
    expect(result.serveUnavailable).toBe(true);
    expect(result.transportError).toContain('fetch failed');
    expect(result.reason).toContain('CLI 兜底');
  });

  it('401 → HTTP 层异常（非 serve 不可用，不该触发 CLI 降级）', async () => {
    const client = captureClient(() => jsonResponse({}, 401)).client;
    const result = await probeServe(client);
    expect(result.healthy).toBe(false);
    expect(result.serveUnavailable).toBe(false);
    expect(result.transportError).toContain('401');
  });

  it('checkedAt 来自注入时钟（确定性断言）', async () => {
    const client = serveClient(() => ({ version: '2.4.5' }));
    const result = await probeServe(client, { now: () => 1_000 });
    expect(result.checkedAt).toBe(1_000);
  });
});

describe('opencode/health — McpProbeCache（10 分钟 TTL）', () => {
  it('默认 TTL = 10 分钟', () => {
    expect(MCP_PROBE_TTL_MS).toBe(10 * 60_000);
    expect(new McpProbeCache().ttlMs).toBe(10 * 60_000);
  });

  it('set/get 命中 + 过期失效（注入时钟）', () => {
    let now = 1_000_000;
    const cache = new McpProbeCache(10_000, () => now);
    const probe = { server: 'kb', tool: 't', healthy: true, source: 'live' as const, latencyMs: 5, checkedAt: now, ttlMs: 10_000, error: null, result: null };
    cache.set(probe);
    expect(cache.get('kb')?.healthy).toBe(true);
    now += 9_999;
    expect(cache.get('kb')).not.toBeNull();
    now += 2;
    expect(cache.get('kb')).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('invalidate 单清/全清 + 非法 ttl 拒绝', () => {
    let now = 0;
    const cache = new McpProbeCache(10_000, () => now);
    const mk = (server: string) => ({ server, tool: 't', healthy: true, source: 'live' as const, latencyMs: 1, checkedAt: now, ttlMs: 10_000, error: null, result: null });
    cache.set(mk('a'));
    cache.set(mk('b'));
    expect(cache.size).toBe(2);
    cache.invalidate('a');
    expect(cache.size).toBe(1);
    cache.invalidate();
    expect(cache.size).toBe(0);
    expect(() => new McpProbeCache(0)).toThrow();
  });
});

describe('opencode/health — probeMcpTool（实调一次工具 + TTL 缓存）', () => {
  function invokerRecording(response: unknown | Error): { invoker: McpToolInvoker; calls: Array<{ server: string; tool: string; args?: unknown }> } {
    const calls: Array<{ server: string; tool: string; args?: unknown }> = [];
    const invoker: McpToolInvoker = async (input) => {
      calls.push({ ...input });
      if (response instanceof Error) throw response;
      return response;
    };
    return { invoker, calls };
  }

  it('live 探活：invoker 收到 {server,tool,args}，healthy true + latency + cache 写入', async () => {
    const { invoker, calls } = invokerRecording({ content: 'pong' });
    let now = 50_000;
    const cache = new McpProbeCache(MCP_PROBE_TTL_MS, () => now);
    const probe = await probeMcpTool({ server: 'kb-jarvis', tool: 'kb_search', args: { q: 'x' } }, { invoker, cache, now: () => now });
    expect(calls).toEqual([{ server: 'kb-jarvis', tool: 'kb_search', args: { q: 'x' } }]);
    expect(probe.healthy).toBe(true);
    expect(probe.source).toBe('live');
    expect(probe.error).toBeNull();
    expect(probe.checkedAt).toBe(50_000);
    expect(cache.size).toBe(1);
  });

  it('TTL 内二次探活走 cache（不重复实调），过期后重新 live', async () => {
    const { invoker, calls } = invokerRecording({ content: 'pong' });
    let now = 100_000;
    const cache = new McpProbeCache(10_000, () => now);
    await probeMcpTool({ server: 'kb', tool: 't' }, { invoker, cache, now: () => now });
    const cached = await probeMcpTool({ server: 'kb', tool: 't' }, { invoker, cache, now: () => now });
    expect(cached.source).toBe('cache');
    expect(calls).toHaveLength(1);
    now += 10_001;
    const liveAgain = await probeMcpTool({ server: 'kb', tool: 't' }, { invoker, cache, now: () => now });
    expect(liveAgain.source).toBe('live');
    expect(calls).toHaveLength(2);
  });

  it('实调失败 → healthy false + error 留痕（负缓存），invalidate 后强制实跑', async () => {
    const { invoker, calls } = invokerRecording(new Error('tool timeout'));
    const cache = new McpProbeCache(10_000, () => 0);
    const probe = await probeMcpTool({ server: 'kb', tool: 't' }, { invoker, cache });
    expect(probe.healthy).toBe(false);
    expect(probe.error).toBe('tool timeout');
    const cachedFailure = await probeMcpTool({ server: 'kb', tool: 't' }, { invoker, cache });
    expect(cachedFailure.source).toBe('cache');
    expect(calls).toHaveLength(1);
    cache.invalidate('kb');
    await probeMcpTool({ server: 'kb', tool: 't' }, { invoker, cache });
    expect(calls).toHaveLength(2);
  });

  it('空 server/tool → McpProbeInputError；缺 invoker → 显性拒绝（拒绝以 list 状态冒充实跑）', async () => {
    const { invoker } = invokerRecording({});
    await expect(probeMcpTool({ server: '', tool: 't' }, { invoker })).rejects.toBeInstanceOf(McpProbeInputError);
    await expect(probeMcpTool({ server: 'kb', tool: ' ' }, { invoker })).rejects.toBeInstanceOf(McpProbeInputError);
    await expect(probeMcpTool({ server: 'kb', tool: 't' }, { invoker: undefined as unknown as McpToolInvoker })).rejects.toThrow('list');
  });
});
