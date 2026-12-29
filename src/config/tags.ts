/**
 * config/tags.ts — 标签登记表（tags.yaml）加载 / 校验 / 合并（03 §4.1）。
 *
 * 校验规则（加载时强制，违规即 TagSchemaError，不静默取默认）：
 * - 标签名 [a-z0-9-]{2,32}；总数 ≤9（防鸡肋纪律）
 * - 顶层 / 标签 / defaults 未知字段报错；version 必须为 1
 * - 每标签必须绑定 cwd 来源：cwd 或 inherit: global（02 坑#2「cwd 决定命令加载，
 *   派单 cwd 显式传」；03 §4.1 示例注「必填其一」）；两者并存视为冲突报错
 * - 每标签至少绑定一个行为差异（cwd/timeout/model/agent/confirm 与 defaults 不同）
 * - timeout 支持 30m/1h/500ms/纯毫秒；解析失败即报错
 * - agent 引用记为字符串（存在性校验按 workspace 粒度由 opencode 层完成，
 *   core 不触网）；null = 通用人格
 *
 * 三级合并（显式参数 > 标签默认 > 全局默认）的唯一定义点在 core/tag-resolver.ts，
 * 本模块经 TagRegistry.resolve 复用，防两处漂移。
 */

import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { mergeDispatchParams, UnknownTagError } from '../core/tag-resolver.js';
import {
  CONFIRM_POLICIES,
  isConfirmPolicy,
  type ConfirmPolicy,
  type DispatchDefaults,
  type ExplicitDispatchParams,
  type ResolvedDispatch,
  type TagSpec,
} from '../core/types.js';

export class TagSchemaError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`标签登记表校验失败（${issues.length} 处）:\n  - ${issues.join('\n  - ')}`);
    this.name = 'TagSchemaError';
    this.issues = issues;
  }
}

const TAG_NAME_PATTERN = /^[a-z0-9-]{2,32}$/;
/** 标签总数上限（01 §5 防鸡肋纪律） */
export const MAX_TAGS = 9;

const ROOT_KEYS = ['version', 'tags', 'defaults'] as const;
const TAG_KEYS = ['description', 'cwd', 'inherit', 'timeout', 'model', 'agent', 'confirm', 'env'] as const;
const DEFAULTS_KEYS = ['cwd', 'timeout', 'model', 'agent', 'confirm'] as const;

export interface TagRegistryOptions {
  /** 标签总数上限（默认 9） */
  maxTags?: number;
}

/** 文件级 defaults 块（已解析为运行时口径） */
export interface TagFileDefaults {
  cwd: string | null;
  timeoutMs: number | null;
  model: string | null;
  agent: string | null;
  confirm: ConfirmPolicy | null;
}

export class TagRegistry {
  readonly defaults: TagFileDefaults;
  readonly #tags: ReadonlyMap<string, TagSpec>;

  constructor(tags: ReadonlyMap<string, TagSpec>, defaults: TagFileDefaults) {
    this.#tags = tags;
    this.defaults = defaults;
  }

  /** 标签总数 */
  get size(): number {
    return this.#tags.size;
  }

  get(tag: string): TagSpec | undefined {
    return this.#tags.get(tag);
  }

  names(): string[] {
    return [...this.#tags.keys()];
  }

  /**
   * 便捷解析入口：三级合并（显式参数 > 标签默认 > 全局默认），
   * 内部复用 core/tag-resolver 的唯一定义点；未知标签显性报错。
   */
  resolve(tag: string, defaults: DispatchDefaults, explicit?: ExplicitDispatchParams): ResolvedDispatch {
    const spec = this.#tags.get(tag);
    if (spec === undefined) {
      throw new UnknownTagError(tag, this.names());
    }
    return mergeDispatchParams(explicit, spec, defaults);
  }
}

/**
 * timeout 解析：支持 30m/1h/2s/500ms/1d 后缀与纯毫秒数字。
 * 解析失败即报错，不静默取默认（03 §4.1）。
 */
export function parseTimeoutMs(value: unknown, context: string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
      throw new TagSchemaError([`${context}: timeout 必须为正整数毫秒或 "30m"/"1h" 等时长，得到 ${String(value)}`]);
    }
    return value;
  }
  if (typeof value === 'string') {
    const match = /^(\d+)(ms|s|m|h|d)?$/.exec(value.trim());
    if (match === null) {
      throw new TagSchemaError([
        `${context}: 无法解析 timeout "${value}"（支持纯毫秒数字或 30m/1h/2s/500ms/1d 后缀）`,
      ]);
    }
    const amount = Number(match[1] ?? '0');
    const unit = match[2] ?? 'ms';
    const multiplier = unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    const ms = amount * multiplier;
    if (ms <= 0) {
      throw new TagSchemaError([`${context}: timeout 必须为正值，得到 "${value}"`]);
    }
    return ms;
  }
  throw new TagSchemaError([`${context}: timeout 必须为毫秒数字或时长字符串，得到 ${typeof value}`]);
}

/** 解析 YAML 文本为标签登记表（校验失败抛 TagSchemaError，一次列出全部问题） */
export function parseTagRegistry(yamlText: string, options: TagRegistryOptions = {}): TagRegistry {
  let doc: unknown;
  try {
    doc = parseYaml(yamlText);
  } catch (err) {
    throw new TagSchemaError([`YAML 解析失败: ${err instanceof Error ? err.message : String(err)}`]);
  }
  if (!isPlainObject(doc)) {
    throw new TagSchemaError(['标签登记表顶层必须是 YAML 对象']);
  }

  const issues: string[] = [];
  const maxTags = options.maxTags ?? MAX_TAGS;

  // ---- 顶层 ----
  for (const key of Object.keys(doc)) {
    if (!(ROOT_KEYS as readonly string[]).includes(key)) {
      issues.push(`未知顶层字段 "${key}"（允许: ${ROOT_KEYS.join('/')}）`);
    }
  }
  if (doc.version !== 1) {
    issues.push(`version 必须为 1，得到 ${doc.version === undefined ? '(缺失)' : JSON.stringify(doc.version)}`);
  }

  // ---- defaults 块（raw 口径，用于行为差异比对与折叠） ----
  const rawDefaults = doc.defaults === undefined ? {} : doc.defaults;
  if (!isPlainObject(rawDefaults)) {
    issues.push('defaults 必须是对象');
  }
  const defaultsRaw = isPlainObject(rawDefaults) ? rawDefaults : {};
  for (const key of Object.keys(defaultsRaw)) {
    if (!(DEFAULTS_KEYS as readonly string[]).includes(key)) {
      issues.push(`defaults: 未知字段 "${key}"（允许: ${DEFAULTS_KEYS.join('/')}）`);
    }
  }
  const defaults: TagFileDefaults = {
    cwd: stringOrNull(defaultsRaw.cwd, 'defaults.cwd', issues),
    timeoutMs: readTimeout(defaultsRaw.timeout, 'defaults.timeout', issues),
    model: stringOrNull(defaultsRaw.model, 'defaults.model', issues),
    agent: agentOrNull(defaultsRaw.agent, 'defaults.agent', issues),
    confirm: confirmOrNull(defaultsRaw.confirm, 'defaults.confirm', issues),
  };

  // ---- tags ----
  const tags = new Map<string, TagSpec>();
  const rawTags = doc.tags;
  if (!isPlainObject(rawTags)) {
    issues.push('缺少 tags 对象');
  } else {
    const names = Object.keys(rawTags);
    if (names.length > maxTags) {
      issues.push(`标签总数 ${names.length} 超过上限 ${maxTags}（防鸡肋纪律）`);
    }
    for (const name of names) {
      const raw = rawTags[name];
      const spec = parseTag(name, raw, defaults, issues);
      if (spec !== null) tags.set(name, spec);
    }
  }

  if (issues.length > 0) throw new TagSchemaError(issues);
  return new TagRegistry(tags, defaults);
}

/** 从 YAML 文件加载标签登记表（文件 IO 错误原样抛出，schema 错误抛 TagSchemaError） */
export function loadTagRegistry(filePath: string, options: TagRegistryOptions = {}): TagRegistry {
  return parseTagRegistry(readFileSync(filePath, 'utf8'), options);
}

// ---------------------------------------------------------------------------
// 单标签解析
// ---------------------------------------------------------------------------

interface RawTagShape {
  description: string | null;
  cwd: string | null;
  hasCwd: boolean;
  inheritCwd: boolean;
  timeoutMs: number | null;
  hasTimeout: boolean;
  model: string | null;
  hasModel: boolean;
  agent: string | null;
  hasAgent: boolean;
  confirm: ConfirmPolicy | null;
  hasConfirm: boolean;
  env: Record<string, string>;
}

function parseTag(name: string, raw: unknown, defaults: TagFileDefaults, issues: string[]): TagSpec | null {
  const ctx = `标签 "${name}"`;
  if (!TAG_NAME_PATTERN.test(name)) {
    issues.push(`${ctx}: 名称不符合 [a-z0-9-]{2,32}`);
  }
  if (!isPlainObject(raw)) {
    issues.push(`${ctx}: 必须是对象`);
    return null;
  }

  for (const key of Object.keys(raw)) {
    if (!(TAG_KEYS as readonly string[]).includes(key)) {
      issues.push(`${ctx}: 未知字段 "${key}"（允许: ${TAG_KEYS.join('/')}）`);
    }
  }

  const shape: RawTagShape = {
    description: stringOrNull(raw.description, `${ctx}.description`, issues),
    cwd: stringOrNull(raw.cwd, `${ctx}.cwd`, issues),
    hasCwd: raw.cwd !== undefined,
    inheritCwd: false,
    timeoutMs: readTimeout(raw.timeout, `${ctx}.timeout`, issues),
    hasTimeout: raw.timeout !== undefined,
    model: stringOrNull(raw.model, `${ctx}.model`, issues),
    hasModel: raw.model !== undefined,
    agent: agentOrNull(raw.agent, `${ctx}.agent`, issues),
    hasAgent: raw.agent !== undefined,
    confirm: confirmOrNull(raw.confirm, `${ctx}.confirm`, issues),
    hasConfirm: raw.confirm !== undefined,
    env: readEnv(raw.env, `${ctx}.env`, issues),
  };

  if (raw.inherit !== undefined) {
    if (raw.inherit === 'global') {
      shape.inheritCwd = true;
    } else {
      issues.push(`${ctx}: inherit 只支持 "global"，得到 ${JSON.stringify(raw.inherit)}`);
    }
  }
  if (shape.hasCwd && shape.inheritCwd) {
    issues.push(`${ctx}: cwd 与 inherit: global 并存冲突，二选一`);
  }
  // cwd 来源必须绑定（02 坑#2：派单 cwd 显式传；03 §4.1 示例「必填其一」）
  if (!shape.hasCwd && !shape.inheritCwd && defaults.cwd === null) {
    issues.push(`${ctx}: 未绑定 cwd（须配置 cwd 或 inherit: global）`);
  }

  // 行为差异检查（03 §4.1：至少一项与 defaults 不同）
  const differs =
    (shape.hasCwd && (defaults.cwd === null || shape.cwd !== defaults.cwd)) ||
    shape.inheritCwd ||
    (shape.hasTimeout && (defaults.timeoutMs === null || shape.timeoutMs !== defaults.timeoutMs)) ||
    (shape.hasModel && (defaults.model === null || shape.model !== defaults.model)) ||
    (shape.hasAgent && (defaults.agent === null || shape.agent !== defaults.agent)) ||
    (shape.hasConfirm && (defaults.confirm === null || shape.confirm !== defaults.confirm));
  if (!differs) {
    issues.push(`${ctx}: 未绑定任何行为差异（cwd/timeout/model/agent/confirm 至少一项需不同于 defaults）`);
  }

  if (issues.some((issue) => issue.startsWith(ctx))) return null;

  return {
    name,
    description: shape.description,
    cwd: shape.hasCwd ? shape.cwd : shape.inheritCwd ? null : defaults.cwd,
    inheritCwd: shape.inheritCwd,
    timeoutMs: shape.hasTimeout ? shape.timeoutMs : defaults.timeoutMs,
    model: shape.hasModel ? shape.model : defaults.model,
    agent: shape.hasAgent ? shape.agent : defaults.agent,
    confirm: shape.hasConfirm ? shape.confirm : defaults.confirm,
    env: shape.env,
  };
}

// ---------------------------------------------------------------------------
// 字段解析辅助（坏值进 issues，不抛出——单次汇报全部问题）
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown, ctx: string, issues: string[]): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0) {
    issues.push(`${ctx}: 必须为非空字符串，得到 ${JSON.stringify(value) ?? String(value)}`);
    return null;
  }
  return value;
}

function agentOrNull(value: unknown, ctx: string, issues: string[]): string | null {
  if (value === undefined) return null;
  if (value === null) return null; // 通用人格
  if (typeof value !== 'string' || value.length === 0) {
    issues.push(`${ctx}: 必须为字符串引用（或 null 表示通用人格），得到 ${JSON.stringify(value) ?? String(value)}`);
    return null;
  }
  return value;
}

function confirmOrNull(value: unknown, ctx: string, issues: string[]): ConfirmPolicy | null {
  if (value === undefined) return null;
  if (!isConfirmPolicy(value)) {
    issues.push(`${ctx}: 必须为 ${CONFIRM_POLICIES.join('|')}，得到 ${JSON.stringify(value) ?? String(value)}`);
    return null;
  }
  return value;
}

function readTimeout(value: unknown, ctx: string, issues: string[]): number | null {
  if (value === undefined) return null;
  try {
    return parseTimeoutMs(value, ctx);
  } catch (err) {
    if (err instanceof TagSchemaError) issues.push(...err.issues.map((issue) => issue));
    else issues.push(`${ctx}: timeout 解析失败`);
    return null;
  }
}

function readEnv(value: unknown, ctx: string, issues: string[]): Record<string, string> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    issues.push(`${ctx}: 必须为字符串到字符串的对象`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof val !== 'string') {
      issues.push(`${ctx}.${key}: 值必须为字符串，得到 ${typeof val}`);
      continue;
    }
    out[key] = val;
  }
  return out;
}
