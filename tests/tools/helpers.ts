/**
 * tests/tools/helpers.ts — tools 层测试共享 runtime 工厂（离线：真实 Ledger 于临时目录，零网络）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import { Ledger } from '../../src/core/ledger.js';
import { TagResolver } from '../../src/core/tag-resolver.js';
import { ConfirmGate } from '../../src/core/confirm-gate.js';
import { OverlapGuard } from '../../src/runner/retry.js';
import { McpProbeCache } from '../../src/opencode/health.js';
import { parseTagRegistry, type TagRegistry } from '../../src/config/tags.js';
import type { DispatchDefaults } from '../../src/core/types.js';
import { TtlCache, type OcMgmtDeps, type OcStatusDeps, type OcToolDeps, type OcToolsRuntime } from '../../src/tools/types.js';

/** 测试标签登记表（wb-dev=auto / prod-ops=required，含行为差异校验通过） */
export const TEST_TAGS_YAML = `
version: 1
tags:
  wb-dev:
    description: 开发工作台编码任务
    cwd: /tmp/wb-dev
    timeout: 30m
    model: tencenttokenplan/glm-5.3-flash
    agent: coder
    confirm: auto
  prod-ops:
    description: 生产相关须确认
    cwd: /tmp/prod-ops
    timeout: 15m
    confirm: required
defaults:
  timeout: 10m
  confirm: auto
`;

export const TEST_DEFAULTS: DispatchDefaults = {
  globalWorkspace: '/tmp/global-ws',
  defaultTimeoutMs: 600_000,
  confirmDefault: 'auto',
};

export interface TestRuntimeOverrides {
  dispatchDefaults?: Partial<DispatchDefaults>;
  registry?: TagRegistry;
  statusDeps?: Partial<OcStatusDeps>;
  /** 管理域依赖覆盖（P1-1：mock clientFactory/runCli/verifyBin 注入） */
  mgmtDeps?: Partial<OcMgmtDeps>;
  /** 固定时钟（默认 Date.now） */
  now?: () => number;
}

export interface TestRuntime {
  rt: OcToolsRuntime;
  deps: OcToolDeps;
  ledger: Ledger;
  dir: string;
  ledgerDbPath: string;
  statusDeps: OcStatusDeps;
  mgmtDeps: OcMgmtDeps;
  now: () => number;
}

/** 构造 tools 层注入 runtime（真实 Ledger + 临时目录；每测独占，afterEach 清理） */
export function makeTestRuntime(overrides: TestRuntimeOverrides = {}): TestRuntime {
  const dir = mkdtempSync(join(tmpdir(), 'hboc-tools-'));
  const ledgerDbPath = join(dir, 'ledger.db');
  const ledger = new Ledger(ledgerDbPath);
  const registry = overrides.registry ?? parseTagRegistry(TEST_TAGS_YAML);
  const dispatchDefaults: DispatchDefaults = { ...TEST_DEFAULTS, ...overrides.dispatchDefaults };
  const now = overrides.now ?? Date.now;
  const statusDeps: OcStatusDeps = {
    clientFactory: () => {
      throw new Error('clientFactory 不应在快照档/未探活路径被调用');
    },
    serveCache: new TtlCache(600_000, now),
    mcpListCache: new TtlCache(600_000, now),
    defaultModelCache: new TtlCache(600_000, now),
    mcpProbeCache: new McpProbeCache(600_000, now),
    mcpProbe: null,
    ledgerDbPath,
    ...overrides.statusDeps,
  };
  // 管理域依赖：默认全部显性报错（测试按需覆盖注入；backupDir 指向临时目录）
  const mgmtDeps: OcMgmtDeps = {
    clientFactory: () => {
      throw new Error('mgmt.clientFactory 未注入（测试需 overrides.mgmtDeps 显式提供 mock client）');
    },
    runCli: async () => {
      throw new Error('mgmt.runCli 未注入（测试需 overrides.mgmtDeps 显式提供 mock CLI）');
    },
    backupDir: join(dir, 'backups'),
    verifyBin: async () => {
      throw new Error('mgmt.verifyBin 未注入（测试需 overrides.mgmtDeps 显式提供）');
    },
    home: '/home/tester',
    ...overrides.mgmtDeps,
  };
  const rt: OcToolsRuntime = {
    ledger,
    tagResolver: new TagResolver(registry, dispatchDefaults),
    tagLookup: registry,
    dispatchDefaults,
    confirmGate: new ConfirmGate(now),
    overlapGuard: new OverlapGuard(undefined, now),
    now,
    status: statusDeps,
    mgmt: mgmtDeps,
  };
  return { rt, deps: { runtime: () => rt }, ledger, dir, ledgerDbPath, statusDeps, mgmtDeps, now };
}

/** 临时目录生命周期挂接（beforeEach/afterEach 成对；dir 由调用方经 makeTestRuntime 独占） */
export function useTempDir(prefix: string): { dir: () => string } {
  let current = '';
  beforeEach(() => {
    current = mkdtempSync(join(tmpdir(), prefix));
  });
  afterEach(() => {
    if (current !== '') rmSync(current, { recursive: true, force: true });
  });
  return { dir: () => current };
}
