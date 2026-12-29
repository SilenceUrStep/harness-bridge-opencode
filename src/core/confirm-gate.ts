/**
 * core/confirm-gate.ts — 确认档闸门（01 §1.1 / 03 §6.1）。
 *
 * 语义：
 * - confirm = auto     → 直通放行
 * - confirm = required → 返回 pending-confirm 状态对象（不阻塞、由上层挂起等批准）
 * - 破坏性操作（第 3 层闸门）固定 required，即使标签档为 auto 也拦截（03 §6.1）
 *
 * evaluate 为纯同步函数：不阻塞、不发通知、不写台账——上层拿到
 * pending-confirm 后自行建卡（TaskStatus = 'pending-confirm'）并走微信批准链路。
 */

import type { ConfirmPolicy } from './types.js';

/** 拦截原因：标签确认档 / 破坏性操作（第 1 层 vs 第 3 层闸门） */
export type ConfirmReason = 'tag-policy' | 'destructive';

/** 挂起请求对象：status 与 TaskStatus 'pending-confirm' 对齐，供上层直接建卡 */
export interface PendingConfirmRequest {
  status: 'pending-confirm';
  tag: string;
  reason: ConfirmReason;
  message: string;
  requestedAt: number;
}

export type ConfirmDecision =
  | { action: 'allow'; request?: undefined }
  | { action: 'pending-confirm'; request: PendingConfirmRequest };

export interface ConfirmEvaluateInput {
  tag: string;
  /** 标签（或全局）确认档 */
  confirm: ConfirmPolicy;
  /** 是否破坏性操作（删除/重启/轮换/移除类） */
  destructive?: boolean;
  /** 破坏性操作的固定确认档（03 §5.1 confirm.destructive，默认 required） */
  destructivePolicy?: ConfirmPolicy;
}

export class ConfirmGate {
  readonly #now: () => number;

  /** now 可注入，便于单测固定时间戳 */
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  evaluate(input: ConfirmEvaluateInput): ConfirmDecision {
    const destructivePolicy: ConfirmPolicy = input.destructivePolicy ?? 'required';

    if (input.destructive === true && destructivePolicy === 'required') {
      return {
        action: 'pending-confirm',
        request: this.#buildRequest(input.tag, 'destructive', `破坏性操作须人工批准（标签 ${input.tag}）`),
      };
    }
    if (input.confirm === 'required') {
      return {
        action: 'pending-confirm',
        request: this.#buildRequest(input.tag, 'tag-policy', `确认档为 required，须人工批准（标签 ${input.tag}）`),
      };
    }
    return { action: 'allow' };
  }

  #buildRequest(tag: string, reason: ConfirmReason, message: string): PendingConfirmRequest {
    return {
      status: 'pending-confirm',
      tag,
      reason,
      message,
      requestedAt: this.#now(),
    };
  }
}
