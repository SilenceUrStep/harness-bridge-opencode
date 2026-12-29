/**
 * tools/types.ts — tools 层共享运行时视图（P0-3）。
 *
 * 依赖规则（P0-3 任务书硬约束）：
 * - tools/ 经 runner/（oc_run/oc_tasks）或直连 opencode/（oc_status 聚合），base 层 core/ 可用
 * - tools/ 不 import config/ 与 hooks/：config 由 index.ts 装配层映射成本视图（PluginConfig 结构满足）
 * - runtime 由 index.ts 惰性构造并注入（execute(config) → runtime），tools 层零配置知识
 */

import type { ConfirmGate } from '../core/confirm-gate.js';
import type { Ledger } from '../core/ledger.js';
import type { DispatchDefaults, TagLookup } from '../core/types.js';
import type { TagResolver } from '../core/tag-resolver.js';
import type { OverlapGuard } from '../runner/retry.js';
import type { McpProbeCache, McpProbeResult, ServeProbeResult } from '../opencode/health.js';
import type { OpencodeClient } from '../opencode/client.js';
import type { BinVerifyResult } from '../opencode/pitfalls.js';
import type { CliRunResult } from '../opencode/cli.js';

// ---------------------------------------------------------------------------
// oc_status 聚合缓存条目（快照档 = 只读缓存；probe 档 = 刷新缓存）
// ---------------------------------------------------------------------------

/** serve 探活 TTL 缓存条目 */
export interface ServeStatusEntry {
  probe: ServeProbeResult;
}

/** MCP list 清单 TTL 缓存条目（连接状态观察，非健康结论——坑防御 #1） */
export interface McpListEntry {
  servers: Array<{ name: string; raw: Record<string, unknown> }>;
  error: string | null;
  checkedAt: number;
}

/** 默认模型 TTL 缓存条目（probe 档经 GET /api/config 采集） */
export interface DefaultModelEntry {
  model: string | null;
  checkedAt: number;
}

/**
 * MCP 真跑探活通道（可注入）：对目标 server 实调一次工具（坑防御 #1）。
 * P0-3 由 index.ts 注入或为 null（null = 只有 list 观察，结论 reliable=false）；
 * 真实实调通道（经会话 prompt）P2 oc_mcp 批次接线。
 */
export type McpProbeRunner = (server: string) => Promise<McpProbeResult>;

/** oc_status 聚合依赖（client 惰性构造：凭证解析失败在 probe 档显性呈现） */
export interface OcStatusDeps {
  clientFactory: () => OpencodeClient;
  /** serve 探活缓存（probe 档写入，快照档只读） */
  serveCache: TtlCache<ServeStatusEntry>;
  /** MCP list 缓存 */
  mcpListCache: TtlCache<McpListEntry>;
  /** 默认模型缓存 */
  defaultModelCache: TtlCache<DefaultModelEntry>;
  /** MCP 真跑探活结论缓存（health.ts 10 分钟 TTL，负缓存） */
  mcpProbeCache: McpProbeCache;
  /** 实调通道；null = 未接线（list-only 结论，reliable=false） */
  mcpProbe: McpProbeRunner | null;
  /** ledger.db 路径（磁盘占用统计） */
  ledgerDbPath: string;
}

// ---------------------------------------------------------------------------
// 管理域（D1-D7）运行时依赖（P1-1）
// ---------------------------------------------------------------------------

/**
 * 管理域运行时依赖（P1-1；index.ts 装配注入，tools 层零配置知识）。
 *
 * 通道纪律（03 §3.1 HTTP→CLI→显性报错；P1-1 任务书）：
 * - HTTP 经 clientFactory 构造 OpencodeClient；serve 不可用时仅 oc_auth login 与
 *   oc_service 服务操作允许降级 CLI（runCli），其余显性报错
 * - runCli 已绑定 config.opencode.cliTimeoutMs（内网禁 30-40s 误杀），调用方可覆盖 timeoutMs
 * - backupDir：配置五步写 .bak.<ts> 快照与资产分发写前备份的落位目录（<dataDir>/backups）
 */
export interface OcMgmtDeps {
  clientFactory: () => OpencodeClient;
  runCli: (args: readonly string[], options?: { timeoutMs?: number }) => Promise<CliRunResult>;
  /** 配置写/资产分发的写前备份落位（强制非空，writeConfigFiveStep 硬约束） */
  backupDir: string;
  /** opencode bin 完整性校验（坑防御 #2；plugin update/remove 后必须跑） */
  verifyBin: () => Promise<BinVerifyResult>;
  /** home 基准（漂移检测全局配置路径解析；测试可注入） */
  home?: string;
}

// ---------------------------------------------------------------------------
// 工具运行时（index.ts 装配注入）
// ---------------------------------------------------------------------------

export interface OcToolsRuntime {
  ledger: Ledger;
  /** 标签解析（未知标签显性报错） */
  tagResolver: TagResolver;
  /** 标签登记表查询视图（oc_run 未知标签报错时列出可用标签） */
  tagLookup: TagLookup;
  /** 派单全局默认（无标签任务的三级合并兜底） */
  dispatchDefaults: DispatchDefaults;
  confirmGate: ConfirmGate;
  overlapGuard: OverlapGuard;
  now: () => number;
  status: OcStatusDeps;
  /** 管理域（D1-D7）依赖视图（P1-1） */
  mgmt: OcMgmtDeps;
}

/** execute(config) → runtime 的惰性解析（index.ts 注入；未装配时显性报错） */
export type RuntimeResolver = (config: unknown) => OcToolsRuntime;

export interface OcToolDeps {
  runtime: RuntimeResolver;
  /** 派单落卡回调（index.ts 装配注入 Workboard 投影；fire-and-forget，实现方自兜错） */
  onTaskCreated?: (task: { id: string; title: string; tag: string | null }, ledger: import('../core/ledger.js').Ledger) => void;
}

// ---------------------------------------------------------------------------
// 通用 TTL 缓存（快照档零副作用的数据源；probe 档刷新）
// ---------------------------------------------------------------------------

export class TtlCache<T> {
  readonly #ttlMs: number;
  readonly #now: () => number;
  #entry: { value: T; storedAt: number } | null = null;

  constructor(ttlMs: number, now: () => number = Date.now) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error(`TtlCache ttlMs 必须为正数，收到 ${String(ttlMs)}`);
    }
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  /** 过期返回 null（惰性淘汰）；快照档只读，无副作用 */
  get(): T | null {
    if (this.#entry === null) return null;
    if (this.#now() - this.#entry.storedAt > this.#ttlMs) {
      this.#entry = null;
      return null;
    }
    return this.#entry.value;
  }

  set(value: T): void {
    this.#entry = { value, storedAt: this.#now() };
  }

  invalidate(): void {
    this.#entry = null;
  }
}
