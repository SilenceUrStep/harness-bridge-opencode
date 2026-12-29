/**
 * core/tag-resolver.ts — 标签解析：参数合并、未知标签显性报错、cwd 兜底标注。
 *
 * 合并优先级（01 §1.1）：AI 显式指定 > 标签默认 > 插件全局默认。标签是兜底不是枷锁。
 *
 * 本模块是三级合并的唯一定义点；config/tags.ts 通过便捷入口复用，防两处漂移。
 * 纯逻辑、零依赖（仅 core/types），可独立单测。
 */

import type {
  DispatchDefaults,
  ExplicitDispatchParams,
  ResolvedDispatch,
  TagLookup,
  TagSpec,
} from './types.js';

/** 未知标签：显性报错并列出可用标签（01 §1.1「不静默兜底」） */
export class UnknownTagError extends Error {
  readonly tag: string;
  readonly available: readonly string[];

  constructor(tag: string, available: readonly string[]) {
    const list = available.length > 0 ? available.join(', ') : '无';
    super(`未知标签 "${tag}"（可用标签: ${list}）`);
    this.name = 'UnknownTagError';
    this.tag = tag;
    this.available = available;
  }
}

/**
 * 三级合并（显式参数 > 标签默认 > 全局默认）。
 *
 * 字段规则：
 * - cwd：显式 > 标签 cwd > 标签 inherit:global（→ globalWorkspace，非兜底）>
 *   全局 globalWorkspace 兜底（此时 fallbackCwd = true）
 * - timeoutMs：显式 > 标签 > defaultTimeoutMs
 * - model：显式 > 标签 > null（= opencode 全局默认模型）
 * - agent：显式（undefined = 沿用标签；null = 显式清空为通用人格）> 标签 > null
 * - confirm：显式 > 标签 > confirmDefault
 * - env：标签 env 与显式 env 浅合并，同键显式覆盖
 */
export function mergeDispatchParams(
  explicit: ExplicitDispatchParams | undefined,
  tag: TagSpec | null,
  defaults: DispatchDefaults,
): ResolvedDispatch {
  const ex: ExplicitDispatchParams = explicit ?? {};

  let cwd: string;
  let fallbackCwd = false;
  if (ex.cwd !== undefined) {
    cwd = ex.cwd;
  } else if (tag?.cwd != null && tag.cwd !== '') {
    cwd = tag.cwd;
  } else if (tag?.inheritCwd) {
    cwd = defaults.globalWorkspace;
  } else {
    // 未配 cwd 且显式未传 → globalWorkspace 兜底，并标注「兜底目录」（01 §1.1）
    cwd = defaults.globalWorkspace;
    fallbackCwd = true;
  }

  return {
    tag: tag?.name ?? '',
    cwd,
    timeoutMs: ex.timeoutMs ?? tag?.timeoutMs ?? defaults.defaultTimeoutMs,
    model: ex.model ?? tag?.model ?? null,
    agent: ex.agent !== undefined ? ex.agent : (tag?.agent ?? null),
    confirm: ex.confirm ?? tag?.confirm ?? defaults.confirmDefault,
    env: { ...(tag?.env ?? {}), ...(ex.env ?? {}) },
    fallbackCwd,
  };
}

/** 标签解析器：登记表查询 + 未知标签报错 + 三级合并 */
export class TagResolver {
  readonly #lookup: TagLookup;
  readonly #defaults: DispatchDefaults;

  constructor(lookup: TagLookup, defaults: DispatchDefaults) {
    this.#lookup = lookup;
    this.#defaults = defaults;
  }

  resolve(tag: string, explicit?: ExplicitDispatchParams): ResolvedDispatch {
    const spec = this.#lookup.get(tag);
    if (spec === undefined) {
      throw new UnknownTagError(tag, this.#lookup.names());
    }
    return mergeDispatchParams(explicit, spec, this.#defaults);
  }
}
