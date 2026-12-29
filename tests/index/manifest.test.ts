/**
 * tests/index/manifest.test.ts — 装配一致性门禁离线单测
 * （manifest contracts.tools ↔ PLUGIN_TOOL_NAMES ↔ 工具定义三方一致；版本对齐）。
 * 全程零宿主启动：直接静态读取与导入 dist 源码模块。
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLUGIN_TOOL_NAMES, PLUGIN_VERSION } from '../../src/index.js';
import { OC_RUN_TOOL_NAME } from '../../src/tools/oc-run.js';
import { OC_TASKS_TOOL_NAME } from '../../src/tools/oc-tasks.js';
import { OC_STATUS_TOOL_NAME } from '../../src/tools/oc-status.js';
import { OC_MODEL_TOOL_NAME } from '../../src/tools/oc-model.js';
import { OC_AUTH_TOOL_NAME } from '../../src/tools/oc-auth.js';
import { OC_MCP_TOOL_NAME } from '../../src/tools/oc-mcp.js';
import { OC_PLUGIN_TOOL_NAME } from '../../src/tools/oc-plugin.js';
import { OC_ASSETS_TOOL_NAME } from '../../src/tools/oc-assets.js';
import { OC_SESSION_TOOL_NAME } from '../../src/tools/oc-session.js';
import { OC_SERVICE_TOOL_NAME } from '../../src/tools/oc-service.js';
import { OC_CONFIG_TOOL_NAME } from '../../src/tools/oc-config.js';

const MANIFEST = JSON.parse(readFileSync(new URL('../../openclaw.plugin.json', import.meta.url), 'utf8')) as {
  id: string;
  version: string;
  contracts: { tools: string[] };
};
const PACKAGE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

/** 11 工具口径（P0 三编排 + P1-1 八管理域；顺序无关集合相等） */
const EXPECTED_TOOL_NAMES = [
  OC_RUN_TOOL_NAME,
  OC_TASKS_TOOL_NAME,
  OC_STATUS_TOOL_NAME,
  OC_MODEL_TOOL_NAME,
  OC_AUTH_TOOL_NAME,
  OC_MCP_TOOL_NAME,
  OC_PLUGIN_TOOL_NAME,
  OC_ASSETS_TOOL_NAME,
  OC_SESSION_TOOL_NAME,
  OC_SERVICE_TOOL_NAME,
  OC_CONFIG_TOOL_NAME,
];

describe('manifest contracts.tools 一致性门禁（02 §2.1）', () => {
  it('manifest contracts.tools 恰为 11 工具名（顺序无关，集合相等）', () => {
    expect(MANIFEST.contracts.tools).toHaveLength(11);
    expect([...MANIFEST.contracts.tools].sort()).toEqual([...EXPECTED_TOOL_NAMES].sort());
  });

  it('PLUGIN_TOOL_NAMES 与 11 工具定义常量一致', () => {
    expect(PLUGIN_TOOL_NAMES).toEqual(EXPECTED_TOOL_NAMES);
    expect(PLUGIN_TOOL_NAMES).toEqual([
      'oc_run',
      'oc_tasks',
      'oc_status',
      'oc_model',
      'oc_auth',
      'oc_mcp',
      'oc_plugin',
      'oc_assets',
      'oc_session',
      'oc_service',
      'oc_config',
    ]);
  });

  it('manifest 无幻影工具（每个名字都有对应定义常量）', () => {
    for (const name of MANIFEST.contracts.tools) {
      expect(EXPECTED_TOOL_NAMES).toContain(name);
    }
  });
});

describe('版本与元数据对齐', () => {
  it('manifest version = package.json version = PLUGIN_VERSION（0.1.0）', () => {
    expect(MANIFEST.version).toBe(PLUGIN_VERSION);
    expect(PACKAGE.version).toBe(PLUGIN_VERSION);
    expect(PLUGIN_VERSION).toBe('0.1.0');
  });

  it('manifest id / activation 语义', () => {
    expect(MANIFEST.id).toBe('harness-bridge-opencode');
    // openclaw plugins build 会把 "always" 规范化为 { onStartup: true }，两种形式均为启动即激活
    const activation = MANIFEST.activation as string | { onStartup?: boolean } | undefined;
    const activates = activation === 'always' || (typeof activation === 'object' && activation?.onStartup === true);
    expect(activates).toBe(true);
  });
});
