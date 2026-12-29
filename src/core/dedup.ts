/**
 * core/dedup.ts — claim-then-send 幂等原语（03 §2.2 / 01 §1.5）。
 *
 * 治「插件代际 retain 防御」：宿主每个 agent turn 可能 retain 新插件实例，
 * 任何跨实例去重/防重发必须落盘 claim-then-send（先写持久化标记再动作），
 * 禁止依赖实例内存态。
 *
 * 跨进程幂等：标记文件用 openSync('wx')（= O_CREAT | O_EXCL | O_WRONLY）原子创建，
 * 并发 / 多进程 / 多代际只有一个赢家先写标记成功。日报 / 告警 / 通知共用。
 *
 * 标记文件布局：<claimFile>.<sha256(key) 前 24 位>.claim —— key 经哈希，
 * 防路径穿越与特殊字符问题，同一 claimFile 下按 key 各自独立。
 */

import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** 落盘的认领记录（先写标记再动作的凭证） */
export interface ClaimRecord {
  key: string;
  claimedAt: number;
  pid: number;
  meta?: Record<string, unknown>;
}

const CLAIM_NAMESPACE = 'hboc-claim-v1';
const CLAIM_SUFFIX = '.claim';

/** 由 claimFile + key 推导标记文件路径（key 哈希化，稳定且防穿越） */
export function claimMarkerPath(claimFile: string, key: string): string {
  const digest = createHash('sha256').update(`${CLAIM_NAMESPACE}\u0000${key}`).digest('hex');
  return `${claimFile}.${digest.slice(0, 24)}${CLAIM_SUFFIX}`;
}

export interface ClaimOptions {
  /** 认领时间（可注入，便于单测） */
  now?: number;
  /** 附带元信息（如日报日期、告警 taskId） */
  meta?: Record<string, unknown>;
}

/**
 * 先写标记，再返回 true/false。
 *
 * 返回 true  = 本进程拿到 claim，调用方随后执行发送等动作；
 * 返回 false = 已被其他进程 / 代际认领，调用方必须跳过动作。
 */
export function checkOrCreate(claimFile: string, key: string, options: ClaimOptions = {}): boolean {
  const marker = claimMarkerPath(claimFile, key);
  mkdirSync(dirname(marker), { recursive: true });

  const record: ClaimRecord = {
    key,
    claimedAt: options.now ?? Date.now(),
    pid: process.pid,
    ...(options.meta !== undefined ? { meta: options.meta } : {}),
  };

  let fd: number;
  try {
    // 'wx' = O_CREAT | O_EXCL | O_WRONLY：存在即 EEXIST，原子认领
    fd = openSync(marker, 'wx');
  } catch (err) {
    if (isErrnoException(err, 'EEXIST')) return false;
    throw err;
  }
  try {
    writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** 读取认领记录（未认领 / 损坏返回 null） */
export function readClaim(claimFile: string, key: string): ClaimRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(claimMarkerPath(claimFile, key), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Partial<ClaimRecord>;
    if (typeof record.key !== 'string' || typeof record.claimedAt !== 'number') return null;
    return parsed as ClaimRecord;
  } catch {
    return null;
  }
}

/** 释放认领（重试 / 测试恢复用；不存在返回 false） */
export function releaseClaim(claimFile: string, key: string): boolean {
  try {
    unlinkSync(claimMarkerPath(claimFile, key));
    return true;
  } catch {
    return false;
  }
}

function isErrnoException(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}
