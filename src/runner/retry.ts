/**
 * runner/retry.ts — 派单防御原语（02 §2；01 §1.1 重试防御）。
 *
 * - 任务指纹：任务书文本归一化后 sha256 前 16 hex——「同任务」的判定键
 * - 重叠派单防御：running 中同 tag+指纹 → 拒绝并提示（01 §1.1「轻量防御」）
 * - 重试计数：超时/失败的重试额度跟踪（canRetry/record/reset）
 *
 * 口径说明（03 §2.2 宿主代际 retain 防御）：内存索引只防同插件实例内的
 * 重叠派单；跨实例/跨重启的强一致由 P0-3 tools 层以 ledger 建卡状态复核
 * （RunningIndex 接口即为此预留——tools 层可换成 ledger 支持）。
 * 超时终止本体在 headless.ts（SIGTERM→宽限→SIGKILL）；本层负责超时后的
 * 重试判定分类（shouldRetryOutcome）。
 */

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// 任务指纹
// ---------------------------------------------------------------------------

/** 归一化：trim + 连续空白折叠为单空格（排版差异不影响「同任务」判定） */
export function normalizeTaskText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** 任务书指纹：sha256(normalized) 前 16 hex（碰撞概率对派单场景可忽略） */
export function fingerprintTaskText(text: string): string {
  return createHash('sha256').update(normalizeTaskText(text), 'utf8').digest('hex').slice(0, 16);
}

/** 重叠判定键：`<tag>:<fingerprint>`（无标签任务 tag=''，键仍成立） */
export function overlapKey(tag: string, fingerprint: string): string {
  return `${tag}:${fingerprint}`;
}

export interface TaskFingerprint {
  tag: string;
  fingerprint: string;
  key: string;
}

export function buildTaskFingerprint(tag: string, taskText: string): TaskFingerprint {
  const fingerprint = fingerprintTaskText(taskText);
  return { tag, fingerprint, key: overlapKey(tag, fingerprint) };
}

// ---------------------------------------------------------------------------
// running 索引与重叠防御
// ---------------------------------------------------------------------------

export interface RunningEntry {
  key: string;
  tag: string;
  fingerprint: string;
  taskId: string;
  startedAt: number;
}

export interface RunningIndex {
  find(key: string): RunningEntry | null;
  add(entry: RunningEntry): void;
  remove(key: string): void;
}

/** 内存实现（默认）：单实例内有效；跨代际强一致见文件头口径 */
export class InMemoryRunningIndex implements RunningIndex {
  readonly #store = new Map<string, RunningEntry>();

  find(key: string): RunningEntry | null {
    return this.#store.get(key) ?? null;
  }

  add(entry: RunningEntry): void {
    this.#store.set(entry.key, entry);
  }

  remove(key: string): void {
    this.#store.delete(key);
  }
}

export interface OverlapDecision {
  allowed: boolean;
  key: string;
  /** 被拒时指向占用中的既有任务 */
  existingTaskId: string | null;
  /** 拒绝提示（01 §1.1「拒绝并提示」）；放行为 null */
  message: string | null;
}

export interface OverlapAdmitInput {
  tag: string;
  taskText: string;
  /** 本次派单的台账任务 id（放行时登记，拒绝时回显占用者） */
  taskId?: string;
}

export class OverlapGuard {
  readonly #index: RunningIndex;
  readonly #now: () => number;

  constructor(index: RunningIndex = new InMemoryRunningIndex(), now: () => number = Date.now) {
    this.#index = index;
    this.#now = now;
  }

  /**
   * 派单前准入检查：同 tag+指纹 running 中 → 拒绝并提示（01 §1.1）。
   * 放行即登记（ taskId 需要调用方回填——admit 时若未给 taskId 登记 'pending'）。
   */
  admit(input: OverlapAdmitInput): OverlapDecision {
    const fingerprint = fingerprintTaskText(input.taskText);
    const key = overlapKey(input.tag, fingerprint);
    const existing = this.#index.find(key);
    if (existing !== null) {
      return {
        allowed: false,
        key,
        existingTaskId: existing.taskId,
        message:
          `同任务重叠派单已拒绝：标签「${input.tag}」下同指纹任务正在运行（task=${existing.taskId}）。` +
          '如确需重跑，请先查询该任务状态（oc_tasks）——终态后重试或更换任务书内容',
      };
    }
    this.#index.add({
      key,
      tag: input.tag,
      fingerprint,
      taskId: input.taskId ?? 'pending',
      startedAt: this.#now(),
    });
    return { allowed: true, key, existingTaskId: null, message: null };
  }

  /** 终态后放行（结算路径调用）；返回是否确实释放了占用 */
  release(tag: string, taskText: string): boolean {
    const key = overlapKey(tag, fingerprintTaskText(taskText));
    const existing = this.#index.find(key);
    if (existing === null) return false;
    this.#index.remove(key);
    return true;
  }

  /** 回填台账任务 id（admit 时未带 taskId 的登记） */
  bindTaskId(tag: string, taskText: string, taskId: string): boolean {
    const key = overlapKey(tag, fingerprintTaskText(taskText));
    const existing = this.#index.find(key);
    if (existing === null) return false;
    this.#index.remove(key);
    this.#index.add({ ...existing, taskId });
    return true;
  }

  entry(tag: string, taskText: string): RunningEntry | null {
    return this.#index.find(overlapKey(tag, fingerprintTaskText(taskText)));
  }
}

// ---------------------------------------------------------------------------
// 重试计数
// ---------------------------------------------------------------------------

export type RetryableOutcome = 'timeout' | 'failed' | 'success' | 'unknown';

/** 终态 → 是否允许自动重试：timeout/failed → true；success → false；unknown → false（fail-loud 交人工） */
export function shouldRetryOutcome(outcome: RetryableOutcome): boolean {
  return outcome === 'timeout' || outcome === 'failed';
}

export interface RetryPolicy {
  /** 重试次数上限（不含首跑） */
  maxRetries: number;
  /** 重试前退避毫秒 */
  backoffMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxRetries: 1, backoffMs: 5_000 };

export interface RetryDecision {
  /** 是否允许本次重试（调用方据此重新派单或转告警） */
  retried: boolean;
  /** 已消耗的重试次数（含本次） */
  attempts: number;
  remaining: number;
  /** 退避后的最早重试时刻（now + backoffMs；null = 不重试） */
  nextAttemptAtMs: number | null;
  reason: string;
}

export class RetryTracker {
  readonly #policy: RetryPolicy;
  readonly #now: () => number;
  readonly #counts = new Map<string, number>();

  constructor(policy: RetryPolicy = DEFAULT_RETRY_POLICY, now: () => number = Date.now) {
    if (!Number.isInteger(policy.maxRetries) || policy.maxRetries < 0) {
      throw new Error(`RetryPolicy.maxRetries 必须为非负整数，收到 ${String(policy.maxRetries)}`);
    }
    this.#policy = policy;
    this.#now = now;
  }

  attempts(key: string): number {
    return this.#counts.get(key) ?? 0;
  }

  canRetry(key: string): boolean {
    return this.attempts(key) < this.#policy.maxRetries;
  }

  /** 记录一次终态并给出重试判定；success/unknown 顺带清零计数 */
  record(key: string, outcome: RetryableOutcome): RetryDecision {
    if (!shouldRetryOutcome(outcome)) {
      const attempts = this.#counts.get(key) ?? 0;
      this.#counts.delete(key);
      return {
        retried: false,
        attempts,
        remaining: this.#policy.maxRetries - attempts,
        nextAttemptAtMs: null,
        reason: outcome === 'success' ? '任务成功，无需重试（计数清零）' : '未知终态不自动重试（fail-loud，交人工判断）',
      };
    }
    const attempts = (this.#counts.get(key) ?? 0) + 1;
    this.#counts.set(key, attempts);
    const retried = attempts <= this.#policy.maxRetries;
    return {
      retried,
      attempts,
      remaining: Math.max(0, this.#policy.maxRetries - attempts),
      nextAttemptAtMs: retried ? this.#now() + this.#policy.backoffMs : null,
      reason: retried
        ? `第 ${attempts}/${this.#policy.maxRetries} 次重试允许（outcome=${outcome}）`
        : `重试额度用尽（${attempts} > ${this.#policy.maxRetries}），转告警与人工处置（01 §1.4 失败必推）`,
    };
  }

  reset(key: string): void {
    this.#counts.delete(key);
  }
}
