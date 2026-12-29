/**
 * core/redact.ts — 输出脱敏（03 §6.2 脱敏红线）。
 *
 * - 凭证类字段只留尾 4 位（前缀 ****；值 ≤4 位时全部掩码，防短值泄漏）
 * - 路径类字段归一化：home 前缀折叠为 ~（防用户名外泄）
 * - 深遍历返回新对象，不改入参；非字符串值（如 costTokens:number）不误伤
 *
 * 匹配方向刻意「宁过勿漏」：键名归一化后做子串匹配（password/secret/token/…），
 * 过度脱敏是安全方向，漏脱敏是事故。台账 meta 不存任务书全文中的敏感段——
 * 派单侧已按纪律脱敏，插件侧本模块做第二层扫描兜底。
 */

import { homedir } from 'node:os';

/** 键名归一化后包含即视为凭证字段（小写、去分隔符后匹配） */
const CREDENTIAL_SUBSTRINGS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'credential',
  'privatekey',
  'accesskey',
  'authorization',
  'auth',
] as const;

/** 路径类键：精确匹配 + dir/path/file/cwd 结尾（cwd/tagsFile/dataDir/logFile…） */
const PATH_KEY_EXACT = new Set([
  'cwd',
  'workdir',
  'workspace',
  'datadir',
  'tagsfile',
  'taskboardfile',
  'home',
  'logfile',
]);

const PATH_KEY_SUFFIX = /(?:dir|path|file|cwd)$/;

export interface RedactOptions {
  /** home 归一化基准（默认 os.homedir()，可注入便于单测） */
  home?: string;
  /** 额外视为凭证的键（归一化后精确匹配） */
  extraCredentialKeys?: readonly string[];
}

/**
 * 凭证值脱敏：>4 位 → '****' + 尾 4 位；≤4 位 → 全掩码 '****'。
 */
export function redactValue(value: string): string {
  if (value.length <= 4) return '****';
  return `****${value.slice(-4)}`;
}

/**
 * 路径归一化：home 下的绝对路径折叠为 ~/…；home 本身折叠为 ~；
 * 其余路径原样返回。
 */
export function normalizePath(input: string, options?: { home?: string }): string {
  const home = options?.home ?? homedir();
  if (home === '') return input;
  if (input === home) return '~';
  if (input.startsWith(`${home}/`)) return `~${input.slice(home.length)}`;
  return input;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isCredentialKey(key: string, extraKeys: readonly string[]): boolean {
  const norm = normalizeKey(key);
  if (CREDENTIAL_SUBSTRINGS.some((frag) => norm.includes(frag))) return true;
  return extraKeys.some((extra) => norm === normalizeKey(extra));
}

function isPathKey(key: string): boolean {
  const norm = normalizeKey(key);
  return PATH_KEY_EXACT.has(norm) || PATH_KEY_SUFFIX.test(norm);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 深遍历脱敏：凭证键的字符串值 → 尾 4 位；路径键的字符串值 → home 归一化；
 * 其余递归。返回新对象，入参不被修改。非对象/数组原样返回。
 */
export function redactRecord(value: unknown, options?: RedactOptions): unknown {
  const home = options?.home ?? homedir();
  const extraKeys = options?.extraCredentialKeys ?? [];

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node)) {
        if (isCredentialKey(key, extraKeys)) {
          // 仅字符串值脱敏；数值/布尔穿过（防 costTokens 等被误伤）
          out[key] = typeof val === 'string' ? redactValue(val) : val;
        } else if (isPathKey(key) && typeof val === 'string') {
          out[key] = normalizePath(val, { home });
        } else {
          out[key] = walk(val);
        }
      }
      return out;
    }
    return node;
  };

  return walk(value);
}
