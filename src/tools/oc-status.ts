/**
 * tools/oc-status.ts — oc_status 一站式状态工具，双档设计（01 §2.8；P0-3 任务书 §1）。
 *
 * - 快照档（默认）：台账 + health TTL 缓存聚合——serve 健康/版本/默认模型/MCP 连接状态/
 *   磁盘占用/running 任务数，毫秒级返回，零副作用（不发 HTTP），可高频调用
 * - probe 档（显式 probe: true）：真跑 serve 探活（health.ts probeServe）+ GET /api/config
 *   默认模型 + GET /api/mcp 清单 + MCP 实调（注入通道），结果刷新 TTL 缓存（探活 10 分钟）
 *
 * MCP 健康结论唯一出口 = pitfalls.resolveMcpHealth（坑防御 #1：list 状态不作结论，
 * 无实调通道时 reliable=false 显性标注）。
 *
 * 依赖规则：tools/ 直连 opencode/（health/endpoints/client 聚合），台账经 core/。
 */

import { Type, type Static } from '@sinclair/typebox';
import { normalizePath } from '../core/redact.js';
import type { Ledger } from '../core/ledger.js';
import type { OpencodeClient } from '../opencode/client.js';
import { probeServe, type McpProbeResult, type ServeProbeResult } from '../opencode/health.js';
import { readConfig } from '../opencode/endpoints/config.js';
import { listMcpServers } from '../opencode/endpoints/mcp.js';
import { resolveMcpHealth, type McpHealthConclusion } from '../opencode/pitfalls.js';
import { statSync } from 'node:fs';
import type { OcToolDeps } from './types.js';

export const OC_STATUS_TOOL_NAME = 'oc_status';

export const ocStatusParameters = Type.Object({
  probe: Type.Optional(
    Type.Boolean({
      description:
        'probe 档（真跑探活，有副作用）：serve HTTP 实测 + 默认模型采集 + MCP list + MCP 实调；' +
        '默认 false = 快照档（台账+缓存聚合，零副作用，毫秒级）',
    }),
  ),
});

export type OcStatusParams = Static<typeof ocStatusParameters>;

export interface OcServeView {
  status: 'healthy' | 'unhealthy' | 'unknown';
  version: string | null;
  latencyMs: number | null;
  checkedAt: number | null;
  source: 'cache' | 'probe' | 'none';
  reason: string;
}

export interface OcMcpServerView {
  name: string;
  healthy: boolean | null;
  reliable: boolean;
  basis: 'real-run' | 'list-only' | 'none';
  reason: string;
}

export interface OcDiskView {
  ledgerBytes: number;
  walBytes: number;
  totalBytes: number;
  dataDir: string;
}

export interface OcStatusSnapshot {
  tier: 'snapshot' | 'probe';
  generatedAt: number;
  serve: OcServeView;
  defaultModel: { model: string | null; checkedAt: number | null; note: string };
  mcp: { servers: OcMcpServerView[]; checkedAt: number | null; note: string };
  disk: OcDiskView;
  tasks: { running: number; pendingConfirm: number };
  notes: string[];
}

/** 从 GET /api/config 响应容错提取默认模型（顶层 model 字段；形态漂移防御） */
export function extractDefaultModel(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const candidates: unknown[] = [record['model'], record['defaultModel']];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return null;
}

/** 从 GET /api/mcp 单条记录容错提取连接状态字符串（形态未知：status/connected 均试） */
export function extractMcpListStatus(raw: Record<string, unknown>): string | null {
  const status = raw['status'];
  if (typeof status === 'string' && status !== '') return status;
  const connected = raw['connected'];
  if (connected === true) return 'connected';
  if (connected === false) return 'disconnected';
  return null;
}

export function buildServeView(serveProbe: ServeProbeResult | null, tier: 'snapshot' | 'probe'): OcServeView {
  if (serveProbe === null) {
    return {
      status: 'unknown',
      version: null,
      latencyMs: null,
      checkedAt: null,
      source: 'none',
      reason:
        tier === 'snapshot'
          ? '未探活（快照档零副作用，不发 HTTP）——传 probe:true 实测'
          : 'probe 档未取得探活结果',
    };
  }
  return {
    status: serveProbe.healthy ? 'healthy' : 'unhealthy',
    version: serveProbe.version,
    latencyMs: serveProbe.latencyMs,
    checkedAt: serveProbe.checkedAt,
    source: tier === 'probe' ? 'probe' : 'cache',
    reason: serveProbe.reason,
  };
}

export function buildMcpViews(
  servers: ReadonlyArray<{ name: string; raw: Record<string, unknown> }> | null,
  probeOf: (server: string) => McpProbeResult | null,
): { servers: OcMcpServerView[]; checkedAt: number | null } {
  if (servers === null || servers.length === 0) {
    return { servers: [], checkedAt: null };
  }
  const views = servers.map((server) => {
    const probe = probeOf(server.name);
    const conclusion: McpHealthConclusion = resolveMcpHealth({
      probe:
        probe === null
          ? null
          : { healthy: probe.healthy, source: probe.source, error: probe.error, checkedAt: probe.checkedAt },
      listStatus: extractMcpListStatus(server.raw),
    });
    return {
      name: server.name,
      healthy: conclusion.healthy,
      reliable: conclusion.reliable,
      basis: conclusion.basis,
      reason: conclusion.reason,
    };
  });
  return { servers: views, checkedAt: null };
}

/** 磁盘占用：ledger.db / -wal / -shm 三件套字节数（本地 stat，毫秒级零副作用） */
export function buildDiskView(ledgerDbPath: string, home?: string): OcDiskView {
  const statSize = (path: string): number => {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  };
  const ledgerBytes = statSize(ledgerDbPath);
  const walBytes = statSize(`${ledgerDbPath}-wal`) + statSize(`${ledgerDbPath}-shm`);
  return {
    ledgerBytes,
    walBytes,
    totalBytes: ledgerBytes + walBytes,
    dataDir: normalizePath(ledgerDbPath, { home }),
  };
}

export function countActiveTasks(ledger: Ledger): { running: number; pendingConfirm: number } {
  const running = ledger.listTasks({ status: 'running' }).length;
  const pendingConfirm = ledger.listTasks({ status: 'pending-confirm' }).length;
  return { running, pendingConfirm };
}

/** 快照档组装（纯聚合：缓存 + 台账 + stat，零副作用毫秒级） */
export function buildSnapshot(
  deps: OcToolDeps,
  config: unknown,
  tier: 'snapshot' | 'probe' = 'snapshot',
  extraNotes: string[] = [],
): OcStatusSnapshot {
  const rt = deps.runtime(config);
  const now = rt.now();
  const notes = [...extraNotes];

  const serveEntry = rt.status.serveCache.get();
  const serve = buildServeView(serveEntry?.probe ?? null, tier);

  const modelEntry = rt.status.defaultModelCache.get();
  const defaultModel = {
    model: modelEntry?.model ?? null,
    checkedAt: modelEntry?.checkedAt ?? null,
    note:
      modelEntry === null
        ? tier === 'snapshot'
          ? '未采集（快照档零副作用）——传 probe:true 经 GET /api/config 采集'
          : 'probe 档未取得默认模型'
        : `缓存采集于 checkedAt=${modelEntry.checkedAt}`,
  };

  const listEntry = rt.status.mcpListCache.get();
  const mcpViews = buildMcpViews(listEntry?.servers ?? null, (server) => rt.status.mcpProbeCache.get(server));
  const mcpNote =
    listEntry === null
      ? '未采集清单——传 probe:true 拉取 GET /api/mcp'
      : (listEntry.error !== null
          ? `清单采集失败：${listEntry.error}（checkedAt=${listEntry.checkedAt}）`
          : `清单 ${listEntry.servers.length} 个（checkedAt=${listEntry.checkedAt}）；` +
            'health 结论以实调为准（坑防御 #1），reliable=false 的行不作健康上报');

  return {
    tier,
    generatedAt: now,
    serve,
    defaultModel,
    mcp: { ...mcpViews, note: mcpNote },
    disk: buildDiskView(rt.status.ledgerDbPath),
    tasks: countActiveTasks(rt.ledger),
    notes,
  };
}

/** probe 档：真跑探活 + 刷新缓存（01 §2.8：探活结果缓存 10 分钟 TTL） */
export async function probeTier(
  deps: OcToolDeps,
  config: unknown,
): Promise<OcStatusSnapshot> {
  const rt = deps.runtime(config);
  const notes: string[] = [];
  let client: OpencodeClient;
  try {
    client = rt.status.clientFactory();
  } catch (err) {
    notes.push(`serve 客户端构造失败：${err instanceof Error ? err.message : String(err)}`);
    return buildSnapshot(deps, config, 'probe', notes);
  }

  // serve 真跑探活（GET /api/info HTTP 实测 + 版本比对，health.ts）
  try {
    const probe = await probeServe(client);
    rt.status.serveCache.set({ probe });
  } catch (err) {
    notes.push(`serve 探活异常：${err instanceof Error ? err.message : String(err)}`);
  }

  // 默认模型采集（GET /api/config，容错：失败不影响其余档位）
  try {
    const raw = await readConfig(client);
    const model = extractDefaultModel(raw);
    rt.status.defaultModelCache.set({ model, checkedAt: rt.now() });
  } catch (err) {
    notes.push(`默认模型采集失败：${err instanceof Error ? err.message : String(err)}`);
  }

  // MCP list（连接状态观察；失败落负缓存条目，快照档可见）
  let servers: Array<{ name: string; raw: Record<string, unknown> }> = [];
  try {
    servers = await listMcpServers(client);
    rt.status.mcpListCache.set({ servers, error: null, checkedAt: rt.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    rt.status.mcpListCache.set({ servers: [], error: message, checkedAt: rt.now() });
    notes.push(`MCP 清单采集失败：${message}`);
  }

  // MCP 真跑探活（实调一次工具；通道未注入 = list-only 结论，坑防御 #1）
  if (rt.status.mcpProbe === null) {
    notes.push('MCP 实调通道未接线——健康结论 reliable=false（list 观察不作结论，坑防御 #1）');
  } else {
    for (const server of servers) {
      try {
        const probe = await rt.status.mcpProbe(server.name);
        rt.status.mcpProbeCache.set(probe);
      } catch (err) {
        notes.push(`MCP 实调异常（${server.name}）：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return buildSnapshot(deps, config, 'probe', notes);
}

export async function ocStatusExecute(
  deps: OcToolDeps,
  params: OcStatusParams,
  config: unknown,
): Promise<OcStatusSnapshot> {
  if (params?.probe === true) {
    return probeTier(deps, config);
  }
  return buildSnapshot(deps, config, 'snapshot');
}

export function ocStatusExecutor(deps: OcToolDeps) {
  return (params: OcStatusParams, config: unknown) => ocStatusExecute(deps, params, config);
}
