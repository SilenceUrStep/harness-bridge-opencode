/**
 * opencode/health.ts — 真跑探活（02 §2；01 §2.8 oc_status probe 档数据源）。
 *
 * 口径（01 §2.6 / 03 §3.1）：
 * - serve 探活必须 HTTP 实测：GET /api/info + 版本返回——进程存活≠服务可用
 *   （GET /session 返回 SPA HTML 的假阳性教训），HTTP 200 + 版本才判健康
 * - MCP 探活 = 实调一次目标 MCP 工具（坑防御 #1：mcp list 假阴性，
 *   健康结论以实跑为准）；结果带 10 分钟 TTL 缓存结构，供 oc_status probe 档复用
 *   ——高频入口不拖慢、排障时结论仍以实跑为准
 */

import { isServeUnavailableError } from './client.js';
import type { OpencodeClient } from './client.js';
import { extractServiceVersion, getServiceInfo } from './endpoints/service.js';

// ---------------------------------------------------------------------------
// serve 探活
// ---------------------------------------------------------------------------

export interface ServeProbeResult {
  healthy: boolean;
  reason: string;
  /** /api/info 返回的版本（null = 未取得） */
  version: string | null;
  expectedVersion: string | null;
  /** null = 未提供期望版本或版本不可解析（不瞎判） */
  versionMatch: boolean | null;
  latencyMs: number | null;
  checkedAt: number;
  /** true = 网络/超时级不可用 → 降级判定挂点（HTTP→CLI→显性报错，03 §6.3） */
  serveUnavailable: boolean;
  transportError: string | null;
}

export interface ServeProbeOptions {
  /** 期望最低版本（兼容判定：实测版本 ≥ 期望） */
  expectedVersion?: string;
  now?: () => number;
}

/**
 * serve 真跑探活：GET /api/info HTTP 实测 + 版本比对。
 * 探活是诊断动作，不健康返回结果对象而非抛错；只有代码/参数缺陷才抛。
 */
export async function probeServe(client: OpencodeClient, options: ServeProbeOptions = {}): Promise<ServeProbeResult> {
  const now = options.now ?? Date.now;
  const checkedAt = now();
  const t0 = now();
  try {
    const raw = await getServiceInfo(client);
    const latencyMs = now() - t0;
    const version = extractServiceVersion(raw);
    if (version === null) {
      return {
        healthy: false,
        reason: 'HTTP 200 但 /api/info 未返回版本——不满足「HTTP 200 + 版本返回」健康判定（03 §3.1）',
        version: null,
        expectedVersion: options.expectedVersion ?? null,
        versionMatch: null,
        latencyMs,
        checkedAt,
        serveUnavailable: false,
        transportError: null,
      };
    }
    const versionMatch = options.expectedVersion !== undefined ? versionAtLeast(version, options.expectedVersion) : null;
    if (versionMatch === false) {
      return {
        healthy: false,
        reason: `serve 版本 ${version} 低于期望 ${options.expectedVersion}（版本比对不通过）`,
        version,
        expectedVersion: options.expectedVersion ?? null,
        versionMatch: false,
        latencyMs,
        checkedAt,
        serveUnavailable: false,
        transportError: null,
      };
    }
    return {
      healthy: true,
      reason:
        versionMatch === null
          ? `HTTP 200 + 版本返回（${version}）`
          : `HTTP 200 + 版本 ${version} ≥ 期望 ${options.expectedVersion}`,
      version,
      expectedVersion: options.expectedVersion ?? null,
      versionMatch,
      latencyMs,
      checkedAt,
      serveUnavailable: false,
      transportError: null,
    };
  } catch (err) {
    const unavailable = isServeUnavailableError(err);
    return {
      healthy: false,
      reason: unavailable
        ? 'serve 不可用（网络/超时）——降级判定：转 CLI 兜底通道（03 §6.3 降级有序）'
        : 'serve HTTP 层异常（401/5xx/非 JSON）——检查凭证与 serve 进程',
      version: null,
      expectedVersion: options.expectedVersion ?? null,
      versionMatch: null,
      latencyMs: null,
      checkedAt,
      serveUnavailable: unavailable,
      transportError: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// 版本比较（逐段数值；v 前缀与 -beta 后缀剥离）
// ---------------------------------------------------------------------------

export function parseVersion(version: string): readonly [number, number, number] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(version.trim());
  if (match === null) return null;
  return [Number(match[1] ?? 0), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/** 逐段比较：a > b → 1，a < b → -1，相等 → 0；任一不可解析抛错（fail-loud） */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === null || pb === null) {
    throw new Error(`版本号不可解析：${pa === null ? a : b}`);
  }
  for (let i = 0; i < 3; i += 1) {
    const av = pa[i] ?? 0;
    const bv = pb[i] ?? 0;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  return 0;
}

/** 兼容判定：actual ≥ expected → true；任一不可解析 → null（不可判定，不瞎判） */
export function versionAtLeast(actual: string, expected: string): boolean | null {
  const pa = parseVersion(actual);
  const pb = parseVersion(expected);
  if (pa === null || pb === null) return null;
  return compareVersions(actual, expected) >= 0;
}

// ---------------------------------------------------------------------------
// MCP 探活（实调一次工具 + 10 分钟 TTL 缓存）
// ---------------------------------------------------------------------------

export const MCP_PROBE_TTL_MS = 10 * 60_000;

export interface McpProbeResult {
  server: string;
  tool: string | null;
  healthy: boolean;
  /** live = 本次实调；cache = TTL 内复用（source 语义见 01 §2.8 probe 档） */
  source: 'live' | 'cache';
  latencyMs: number | null;
  checkedAt: number;
  ttlMs: number;
  error: string | null;
  /** 实调原始返回（供排障；大小由 invoker 决定） */
  result: unknown;
}

export type McpToolInvoker = (input: { server: string; tool: string; args?: unknown }) => Promise<unknown>;

/**
 * MCP 探活 TTL 缓存（01 §2.8：probe 档结果缓存 10 分钟，高频入口不拖慢）。
 * 失败结论也缓存（负缓存）防故障期高频重试放大副作用；
 * 排障时可 invalidate 后强制实跑。
 */
export class McpProbeCache {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #store = new Map<string, { result: McpProbeResult; storedAt: number }>();

  constructor(ttlMs: number = MCP_PROBE_TTL_MS, now: () => number = Date.now) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error(`McpProbeCache ttlMs 必须为正数，收到 ${ttlMs}`);
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  get(server: string): McpProbeResult | null {
    const entry = this.#store.get(server);
    if (entry === undefined) return null;
    if (this.#now() - entry.storedAt > this.#ttlMs) {
      this.#store.delete(server);
      return null;
    }
    return entry.result;
  }

  set(result: McpProbeResult): void {
    this.#store.set(result.server, { result, storedAt: this.#now() });
  }

  /** 不传 server = 全清 */
  invalidate(server?: string): void {
    if (server === undefined) this.#store.clear();
    else this.#store.delete(server);
  }

  get size(): number {
    return this.#store.size;
  }
}

export interface McpProbeInput {
  server: string;
  tool: string;
  args?: unknown;
}

export interface McpProbeDeps {
  /**
   * 实调通道（必注入）：对目标 MCP 工具发起一次真实调用。
   * 真实通道实现（经会话 prompt / 集成端点）由 P2 oc_mcp 批次接线——
   * 本层拒绝以 GET /api/mcp 的 list 状态冒充实跑结论（坑防御 #1）。
   */
  invoker: McpToolInvoker;
  cache?: McpProbeCache;
  now?: () => number;
}

export class McpProbeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpProbeInputError';
  }
}

/**
 * MCP 真跑探活：实调一次目标 MCP 工具。
 * 探活是诊断动作：调用失败归入 healthy:false 结果，不抛；
 * 但缺 invoker / 空 server-tool 是调用方缺陷 → 显性抛错。
 */
export async function probeMcpTool(input: McpProbeInput, deps: McpProbeDeps): Promise<McpProbeResult> {
  if (typeof input.server !== 'string' || input.server.trim() === '') {
    throw new McpProbeInputError('probeMcpTool 需要非空 server 名');
  }
  if (typeof input.tool !== 'string' || input.tool.trim() === '') {
    throw new McpProbeInputError('probeMcpTool 需要非空 tool 名——没有实调就没有健康结论（坑防御 #1）');
  }
  if (typeof deps.invoker !== 'function') {
    throw new McpProbeInputError('probeMcpTool 必须显式注入 invoker（实调通道）——拒绝以 mcp list 状态冒充实跑结论（坑防御 #1）');
  }

  const now = deps.now ?? Date.now;
  const cached = deps.cache?.get(input.server);
  if (cached !== undefined && cached !== null) {
    return { ...cached, source: 'cache', ttlMs: deps.cache?.ttlMs ?? cached.ttlMs };
  }
  const checkedAt = now();
  const t0 = now();
  try {
    const result = await deps.invoker({ server: input.server, tool: input.tool, args: input.args });
    const probe: McpProbeResult = {
      server: input.server,
      tool: input.tool,
      healthy: true,
      source: 'live',
      latencyMs: now() - t0,
      checkedAt,
      ttlMs: deps.cache?.ttlMs ?? MCP_PROBE_TTL_MS,
      error: null,
      result,
    };
    deps.cache?.set(probe);
    return probe;
  } catch (err) {
    const probe: McpProbeResult = {
      server: input.server,
      tool: input.tool,
      healthy: false,
      source: 'live',
      latencyMs: now() - t0,
      checkedAt,
      ttlMs: deps.cache?.ttlMs ?? MCP_PROBE_TTL_MS,
      error: err instanceof Error ? err.message : String(err),
      result: null,
    };
    deps.cache?.set(probe);
    return probe;
  }
}
