/**
 * tools/mgmt-gate.ts — 管理域统一确认闸门（P1-1 任务书「统一闸门设计」）。
 *
 * 三档语义（管理域工具无标签档，直接以操作类别定级）：
 * 1. 读操作直通：不经过本模块（工具层读分支直接返回，无 confirm 参数语义、无副作用）。
 * 2. 写操作默认 required：首次调用（confirm 缺省/required）不执行写，返回
 *    pendingConfirm{action, affects, confirmToken} 并落台账卡（source='mgmt',
 *    status='pending-confirm'，title=动作描述）；二次调用 confirm:'auto' + 同
 *    confirmToken 才真执行——执行前校验 token 对应 pending 卡存在（且动作/参数
 *    摘要一致，防 token 跨操作误用），执行后该卡转 success/failed。
 *    非破坏性写显式 confirm:'auto'（无 token）= 直通执行（落卡 running → 结算）。
 * 3. 破坏性升级：插件移除/会话删除/服务 restart·stop/MCP 断开四类，即使
 *    confirm:'auto' 也强制走两段式，且 pendingConfirm.affects 必须是实拉受影响
 *    清单（restart 列 running 会话数、会话删除列将删会话清单、插件移除列
 *    插件名+版本）——由各工具构造 descriptor 时保证。
 *
 * 台账纪律（03 §4.2 + P1-1 任务书）：
 * - 所有写操作 insertTask(source:'mgmt', tag='mgmt:<domain>')；执行留痕
 *   appendEvent(kind:'result', payload 含动作与影响面)；挂起留痕 kind:'confirm'
 * - meta 只存动作/影响面/参数摘要（digest），不存原始参数——防配置补丁等
 *   敏感段进台账（03 §6.2 同口径）
 * - mgmt pending-confirm 卡不走 lost-sweep 超时清理（lifecycle/lost-sweep.ts
 *   显式跳过），避免长时间等人确认被误标 lost
 */

import { Type } from '@sinclair/typebox';
import { createHash, randomUUID } from 'node:crypto';
import { MGMT_TAG_PREFIX, type TaskRecord } from '../core/types.js';
import type { Ledger } from '../core/ledger.js';

// ---------------------------------------------------------------------------
// 输入 / 输出形状
// ---------------------------------------------------------------------------

/** 管理写操作描述符（工具层构造：动作可读、影响面如实、执行体闭包） */
export interface MgmtWriteDescriptor {
  /** 管理域短名（tag = mgmt:<domain>；如 model/auth/mcp/plugin/assets/session/service/config） */
  domain: string;
  /** 人类可读动作描述（台账 title 与 pendingConfirm.action） */
  action: string;
  /** 受影响对象清单（破坏性操作必须是实拉清单，非占位文案） */
  affects: string[];
  /** 破坏性操作（四类）：强制两段式，即使 confirm:'auto' */
  destructive: boolean;
  /** 参数摘要（token 二次调用一致性校验；不含 confirm/confirmToken 本身） */
  digest?: Record<string, unknown>;
  /** 执行体：返回工具成功载荷（含 {error} 视为失败）；抛异常按失败结算 */
  execute: () => Promise<Record<string, unknown>>;
}

export interface MgmtGateRuntime {
  ledger: Ledger;
  now: () => number;
}

export interface MgmtPendingConfirm {
  /** 人类可读动作描述 */
  action: string;
  /** 受影响对象清单 */
  affects: string[];
  /** 二次调用原样带回（confirm:'auto' + confirmToken） */
  confirmToken: string;
}

export type MgmtWriteResult =
  | {
      /** 已执行（token 二段式或非破坏性 confirm:'auto' 直通） */
      confirmed: true;
      /** 台账卡 id（success/failed 终态） */
      cardId: string;
      /** 工具成功载荷（可能含 {error}——已知失败显性呈现） */
      result: Record<string, unknown>;
    }
  | {
      /** 已挂起待确认（未执行任何写） */
      confirmed: false;
      /** 台账 pending-confirm 卡 id */
      cardId: string;
      pendingConfirm: MgmtPendingConfirm;
    }
  | { error: string };

// ---------------------------------------------------------------------------
// 参数摘要（键排序稳定序列化 → sha256 前 24 位；跨调用一致性校验用）
// ---------------------------------------------------------------------------

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([key, val]) => `${JSON.stringify(key)}:${stableStringify(val)}`).join(',')}}`;
}

export function stableDigest(value: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 24);
}

// ---------------------------------------------------------------------------
// 闸门主流程
// ---------------------------------------------------------------------------

/**
 * 管理写操作统一入口。返回值恒为对象：
 * - {error} 显性失败（token 无效/不匹配）
 * - {confirmed:false, pendingConfirm} 两段式第一阶段（未执行任何写）
 * - {confirmed:true, cardId, result} 已执行（result.error 存在 = 已知执行失败，卡 failed）
 */
export async function runMgmtWrite(
  rt: MgmtGateRuntime,
  descriptor: MgmtWriteDescriptor,
  confirm?: 'auto' | 'required',
  confirmToken?: string,
): Promise<MgmtWriteResult> {
  const tag = `${MGMT_TAG_PREFIX}${descriptor.domain}`;
  const digest = stableDigest(descriptor.digest ?? {});

  // ---- 二次调用：token 校验 → 执行 → 卡结算 ----
  const token = typeof confirmToken === 'string' ? confirmToken.trim() : '';
  if (token !== '') {
    const card = findPendingCardByToken(rt.ledger, token);
    if (card === null) {
      return {
        error:
          `确认令牌无效或已消费（${token}）——首次调用返回的 confirmToken 需原样带回，` +
          '且对应 pending-confirm 卡仍在等待；过期/已消费请重新发起',
      };
    }
    if (card.meta?.['action'] !== descriptor.action || card.meta?.['digest'] !== digest) {
      return {
        error:
          '确认令牌与当前操作不匹配（动作描述或参数摘要与挂起卡不一致）——' +
          'token 不可跨操作复用；请带原参数重新发起或用新 token 对齐',
      };
    }
    return await settleCard(rt, card.id, descriptor);
  }

  // ---- 首次调用：破坏性强制两段式；非破坏性 confirm:'auto' 直通；其余挂起 ----
  if (descriptor.destructive || confirm !== 'auto') {
    const newToken = randomUUID();
    const reason = descriptor.destructive ? '破坏性操作强制两段式确认' : '写操作默认确认档 required';
    const rec = rt.ledger.insertTask({
      tag,
      title: descriptor.action,
      status: 'pending-confirm',
      source: 'mgmt',
      startedAt: null,
      meta: {
        confirmToken: newToken,
        action: descriptor.action,
        affects: descriptor.affects,
        digest,
        destructive: descriptor.destructive,
        requestedAt: rt.now(),
      },
    });
    rt.ledger.appendEvent(rec.id, 'confirm', {
      action: descriptor.action,
      affects: descriptor.affects,
      destructive: descriptor.destructive,
      reason,
      requestedAt: rt.now(),
    });
    return {
      confirmed: false,
      cardId: rec.id,
      pendingConfirm: { action: descriptor.action, affects: descriptor.affects, confirmToken: newToken },
    };
  }

  // 非破坏性 + 显式 confirm:'auto' → 落 running 卡直通执行
  const rec = rt.ledger.insertTask({
    tag,
    title: descriptor.action,
    status: 'running',
    source: 'mgmt',
    startedAt: rt.now(),
    meta: {
      action: descriptor.action,
      affects: descriptor.affects,
      digest,
      auto: true,
    },
  });
  return await settleCard(rt, rec.id, descriptor);
}

/** 按 confirmToken 定位 pending-confirm 管理卡（token 存于 meta，跨重启持久） */
export function findPendingCardByToken(ledger: Ledger, token: string): TaskRecord | null {
  const pending = ledger.listTasks({ status: 'pending-confirm', source: 'mgmt' });
  return pending.find((rec) => rec.meta?.['confirmToken'] === token) ?? null;
}

/** 执行体调用 + 卡终态结算 + result 事件留痕（成功/失败都留，先结算再返回） */
async function settleCard(
  rt: MgmtGateRuntime,
  cardId: string,
  descriptor: MgmtWriteDescriptor,
): Promise<Extract<MgmtWriteResult, { confirmed: true }>> {
  let payload: Record<string, unknown>;
  try {
    payload = await descriptor.execute();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    rt.ledger.updateTaskStatus(cardId, 'failed', { errorText: message, meta: { action: descriptor.action } });
    rt.ledger.appendEvent(cardId, 'result', {
      kind: 'mgmt-exec',
      action: descriptor.action,
      affects: descriptor.affects,
      outcome: 'failed',
      error: message,
    });
    return {
      confirmed: true,
      cardId,
      result: { error: `管理写操作执行失败（卡已转 failed）：${message}` },
    };
  }

  const knownError = typeof payload['error'] === 'string' ? (payload['error'] as string) : null;
  if (knownError !== null) {
    rt.ledger.updateTaskStatus(cardId, 'failed', { errorText: knownError, meta: { action: descriptor.action } });
  } else {
    rt.ledger.updateTaskStatus(cardId, 'success', { meta: { action: descriptor.action } });
  }
  rt.ledger.appendEvent(cardId, 'result', {
    kind: 'mgmt-exec',
    action: descriptor.action,
    affects: descriptor.affects,
    outcome: knownError === null ? 'success' : 'failed',
    ...(knownError === null ? {} : { error: knownError }),
  });
  return { confirmed: true, cardId, result: payload };
}

// ---------------------------------------------------------------------------
// 工具层共用参数片段（写操作 confirm 字段；读操作忽略）
// ---------------------------------------------------------------------------

/** 管理域写操作共用的 confirm / confirmToken 参数（typebox 片段，工具展开进 Type.Object） */
export const mgmtConfirmParams = {
  confirm: Type.Optional(
    Type.Union([Type.Literal('auto'), Type.Literal('required')], {
      description:
        '写操作确认档（读操作忽略）：缺省/required = 返回 pendingConfirm 挂起不执行；' +
        "auto + confirmToken = 执行挂起操作；非破坏性写可 auto 直通（破坏性操作即使 auto 也强制两段式）",
    }),
  ),
  confirmToken: Type.Optional(
    Type.String({
      description: '二次调用回带首次返回的 confirmToken（uuid）；缺省 = 视为首次调用（挂起）',
    }),
  ),
} as const;
