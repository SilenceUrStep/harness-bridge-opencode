/**
 * opencode/endpoints/config.ts — 配置域（能力清单 §6）。
 *
 * 读：GET /api/config（四层覆盖链合并后的生效值）。
 * 写：强制五步流程（03 §3.2，API 配置类写专属；D4 资产文件写另有专属流程）：
 *
 *   读(GET /api/config) → 改(内存 patch) → 校验(JSONC 语义解析+schema 比对)
 *   → 写(PATCH /api/experimental/config，写前自动 .bak.<ts>)
 *   → reload(POST /api/location/reload) + 读回验证(比对生效值)
 *
 * 任一步失败即中止并抛 ConfigWriteError（含已落盘备份路径与回滚提示），
 * 绝不裸改文件（坑防御 #4；铁律#69/#77：falsetrue 事故与 crash loop 29.5h 事故的制度化防御）。
 * PATCH /api/experimental/config 为 experimental 端点：结果带标注（坑防御 #8）。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OpencodeClient } from '../client.js';
import { asRecord } from './shared.js';

/** GET /api/config — 配置读取（生效值） */
export async function readConfig(client: OpencodeClient): Promise<Record<string, unknown>> {
  return asRecord(await client.get('/api/config'), 'GET /api/config');
}

export type ConfigWriteStep = 'read' | 'mutate' | 'validate' | 'write' | 'reload' | 'readBack';

export class ConfigWriteError extends Error {
  readonly step: ConfigWriteStep;
  /** 已落盘的写前快照路径（若已生成）——回滚提示用 */
  readonly backupPath: string | null;
  override readonly cause?: unknown;

  constructor(step: ConfigWriteStep, message: string, options?: { backupPath?: string | null; cause?: unknown }) {
    super(message);
    this.name = 'ConfigWriteError';
    this.step = step;
    this.backupPath = options?.backupPath ?? null;
    this.cause = options?.cause;
  }
}

export interface ConfigWriteInput {
  /** 要合并进配置的补丁（对象深合并；数组/标量整体替换） */
  patch: Record<string, unknown>;
  /**
   * 写前快照落位目录（强制，01 §2.7「写前备份 .bak.<时间戳> 每次写前」）。
   * 快照 = 写入前的完整配置 JSON。
   */
  backupDir: string;
  /**
   * schema 比对钩子（第 3 步校验）：P1 起 tools 层注入 typebox 校验器；
   * 本层默认只做 JSON 语义守门（合并结果必须可无损 JSON 化）。
   */
  validator?: (merged: Record<string, unknown>) => void;
  now?: () => number;
  writeFileImpl?: (path: string, content: string) => Promise<void>;
  mkdirImpl?: (dir: string) => Promise<void>;
}

export interface ConfigWriteResult {
  ok: true;
  /** .bak.<ts> 快照文件路径 */
  backupPath: string;
  /** 实际生效的补丁叶子路径（读回验证通过的集合） */
  appliedLeafPaths: string[];
  reloadOk: true;
  experimental: true;
  durationMs: number;
}

/**
 * 五步写流程（03 §3.2）。第 5 步「reload+读回验证」在错误分类上拆为
 * reload / readBack 两粒度，便于定位失败点。
 *
 * 写步请求体 = 补丁对象（PATCH 语义按部分更新）；读回验证以合并期望
 * 逐叶子路径比对，任何服务端解释偏差都会在读回步暴露。
 */
export async function writeConfigFiveStep(client: OpencodeClient, input: ConfigWriteInput): Promise<ConfigWriteResult> {
  const now = input.now ?? Date.now;
  const startedAt = now();

  if (typeof input.backupDir !== 'string' || input.backupDir.trim() === '') {
    throw new ConfigWriteError('write', 'writeConfigFiveStep 需要非空 backupDir——写前 .bak.<ts> 备份是硬约束（01 §2.7），拒绝无备份写');
  }
  const patchKeys = Object.keys(input.patch);
  if (patchKeys.length === 0) {
    throw new ConfigWriteError('mutate', 'patch 为空：无变更不写（拒绝空跑五步流程制造台账噪音）');
  }

  let backupPath: string | null = null;

  try {
    // 第 1 步：读
    const raw = await readConfig(client).catch((err: unknown) => {
      throw new ConfigWriteError('read', `五步写流程第 1 步（读 GET /api/config）失败：${err instanceof Error ? err.message : String(err)}`, { cause: err });
    });

    // 第 2 步：改（内存 patch，不落盘）
    const merged = deepMergeConfig(raw, input.patch);

    // 第 3 步：校验（JSON 语义解析 + schema 比对钩子）
    try {
      JSON.parse(JSON.stringify(merged));
    } catch (err) {
      throw new ConfigWriteError('validate', `五步写流程第 3 步（校验）失败：合并结果不是合法 JSON（JSONC 语义守门）`, { cause: err });
    }
    try {
      input.validator?.(merged);
    } catch (err) {
      throw new ConfigWriteError('validate', `五步写流程第 3 步（校验）失败：schema 比对未通过——${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }

    // 第 4 步：写（写前自动 .bak.<ts> 快照，PATCH /api/experimental/config）
    const stamp = formatTimestamp(now());
    backupPath = join(input.backupDir, `opencode.jsonc.bak.${stamp}.json`);
    const writeImpl = input.writeFileImpl ?? writeFile;
    const mkdirImpl = input.mkdirImpl ?? ((dir: string) => mkdir(dir, { recursive: true }));
    await mkdirImpl(input.backupDir);
    await writeImpl(backupPath, `${JSON.stringify(raw, null, 2)}\n`);
    await client.patch('/api/experimental/config', input.patch).catch((err: unknown) => {
      throw new ConfigWriteError('write', `五步写流程第 4 步（写 PATCH /api/experimental/config）失败：${err instanceof Error ? err.message : String(err)}｜配置未变更，可从备份核对：${backupPath ?? '(未落盘)'}`, {
        backupPath,
        cause: err,
      });
    });

    // 第 5 步：reload + 读回验证
    await client.post('/api/location/reload').catch((err: unknown) => {
      throw new ConfigWriteError('reload', `五步写流程第 5 步（reload POST /api/location/reload）失败：${err instanceof Error ? err.message : String(err)}｜写已提交但未热生效，可从备份核对：${backupPath ?? '(未落盘)'}`, {
        backupPath,
        cause: err,
      });
    });
    const actual = await readConfig(client).catch((err: unknown) => {
      throw new ConfigWriteError('readBack', `五步写流程第 5 步（读回 GET /api/config）失败：${err instanceof Error ? err.message : String(err)}`, {
        backupPath,
        cause: err,
      });
    });
    const leafPaths = collectLeafPaths(input.patch);
    for (const path of leafPaths) {
      const expected = getValueAtPath(merged, path);
      const actualValue = getValueAtPath(actual, path);
      if (!jsonEqual(expected, actualValue)) {
        throw new ConfigWriteError(
          'readBack',
          `五步写流程第 5 步（读回验证）失败：路径 ${path.map((seg) => String(seg)).join('/')} 期望 ${JSON.stringify(expected) ?? 'undefined'}，实际 ${JSON.stringify(actualValue) ?? 'undefined'}｜reload 后生效值与期望不符，可从备份回滚：${backupPath ?? '(未落盘)'}`,
          { backupPath },
        );
      }
    }

    return {
      ok: true,
      backupPath: backupPath,
      appliedLeafPaths: leafPaths.map((path) => path.map((seg) => String(seg)).join('.')),
      reloadOk: true,
      experimental: true,
      durationMs: now() - startedAt,
    };
  } catch (err) {
    if (err instanceof ConfigWriteError) throw err;
    throw new ConfigWriteError('write', `五步写流程未知异常：${err instanceof Error ? err.message : String(err)}`, { backupPath, cause: err });
  }
}

// ---------------------------------------------------------------------------
// 纯函数（独立单测）
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 内存合并：对象递归深合并；数组与标量整体替换（与 03 §3.2「改(内存 patch)」一致） */
export function deepMergeConfig(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      out[key] = deepMergeConfig(current, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

const MISSING = Symbol('config-path-missing');

/** 收集补丁的叶子路径（对象递归展开；数组与标量视为叶子） */
export function collectLeafPaths(value: Record<string, unknown>, prefix: readonly string[] = []): string[][] {
  const paths: string[][] = [];
  for (const [key, child] of Object.entries(value)) {
    const path = [...prefix, key];
    if (isPlainObject(child) && Object.keys(child).length > 0) {
      paths.push(...collectLeafPaths(child, path));
    } else {
      paths.push(path);
    }
  }
  return paths;
}

export function getValueAtPath(record: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = record;
  for (const segment of path) {
    if (!isPlainObject(current)) return MISSING;
    current = current[segment];
  }
  return current;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === MISSING || b === MISSING) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}
