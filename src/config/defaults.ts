/**
 * config/defaults.ts — 全局默认值与路径展开（03 §5.1）。
 *
 * 默认值以 typebox schema 的 default 为唯一来源（防两处漂移）：
 * defaultPluginConfig() = validatePluginConfig({})。
 *
 * 路径 env 化（03 §5.1）：支持 ~ 展开与 $VAR / ${VAR} 引用，禁写死。
 */

import { homedir } from 'node:os';
import type { DispatchDefaults } from '../core/types.js';
import { validatePluginConfig, type PluginConfig } from './schema.js';

export interface PathExpandOptions {
  /** 环境变量表（默认 process.env，可注入便于单测） */
  env?: Record<string, string | undefined>;
  /** home 基准（默认 os.homedir()，可注入便于单测） */
  home?: string;
}

/**
 * 展开路径中的 ~ 与环境变量引用：
 * - 行首 `~` / `~/…` → home（字符串中间的 ~ 不碰，防误伤文件名）
 * - `$VAR` / `${VAR}` → 已定义则替换，未定义保持原样（宁可漏展开不可瞎猜）
 */
export function expandPath(input: string, options?: PathExpandOptions): string {
  const env = options?.env ?? process.env;
  const home = options?.home ?? homedir();

  const expanded = input.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare;
      if (name === undefined) return match;
      const value = env[name];
      return value === undefined ? match : value;
    },
  );

  if (expanded === '~') return home;
  if (expanded.startsWith('~/') || expanded.startsWith('~\\')) return home + expanded.slice(1);
  return expanded;
}

/** 全局默认配置（每次返回全新对象，防共享可变状态） */
export function defaultPluginConfig(): PluginConfig {
  return validatePluginConfig({});
}

/** PluginConfig → core 派单全局默认（cwd 兜底已做 ~ 展开） */
export function dispatchDefaultsFromConfig(config: PluginConfig): DispatchDefaults {
  return {
    globalWorkspace: expandPath(config.globalWorkspace),
    defaultTimeoutMs: config.defaultTimeoutMs,
    confirmDefault: config.confirm.default,
  };
}
