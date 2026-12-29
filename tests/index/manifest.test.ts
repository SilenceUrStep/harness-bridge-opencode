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

const MANIFEST = JSON.parse(readFileSync(new URL('../../openclaw.plugin.json', import.meta.url), 'utf8')) as {
  id: string;
  version: string;
  contracts: { tools: string[] };
};
const PACKAGE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

describe('manifest contracts.tools 一致性门禁（02 §2.1）', () => {
  it('manifest contracts.tools 恰为三工具名（顺序无关，集合相等）', () => {
    expect([...MANIFEST.contracts.tools].sort()).toEqual([...PLUGIN_TOOL_NAMES].sort());
  });

  it('PLUGIN_TOOL_NAMES 与三工具定义常量一致', () => {
    expect(PLUGIN_TOOL_NAMES).toEqual([OC_RUN_TOOL_NAME, OC_TASKS_TOOL_NAME, OC_STATUS_TOOL_NAME]);
    expect(PLUGIN_TOOL_NAMES).toEqual(['oc_run', 'oc_tasks', 'oc_status']);
  });

  it('manifest 无幻影工具（每个名字都有对应定义常量）', () => {
    const known = [OC_RUN_TOOL_NAME, OC_TASKS_TOOL_NAME, OC_STATUS_TOOL_NAME];
    for (const name of MANIFEST.contracts.tools) {
      expect(known).toContain(name);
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
