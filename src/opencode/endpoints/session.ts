/**
 * opencode/endpoints/session.ts — 会话域薄封装（能力清单 §1：最强域，全生命周期可编程）。
 *
 * P0-P2 覆盖：列表 / 详情 / 创建续接 / 提示驱动 / 分叉 / 压缩 / 中断。
 * 端点路径以 2026-12-25 实拉 OpenAPI 为准；响应形状归一化失败显性报错（shared.ts）。
 *
 * 能力清单域 1 其余端点（revert/move/inbox/context/export/import/delete/stats/permission…）
 * 由 D5 批次（oc_session）按需补齐——此处不预铺，防「预封装无人用」的鸡肋。
 */

import type { OpencodeClient } from '../client.js';
import { asIdentifiedList, asIdentifiedRecord, encodePathSegment, type IdentifiedRecord } from './shared.js';

export type SessionRecord = IdentifiedRecord;

/** GET /api/session — 会话列表（按 project 分） */
export async function listSessions(client: OpencodeClient): Promise<SessionRecord[]> {
  return asIdentifiedList(await client.get('/api/session'), 'GET /api/session');
}

/** GET /api/session/{id} — 会话详情 */
export async function getSession(client: OpencodeClient, sessionId: string): Promise<SessionRecord> {
  const path = `/api/session/${encodePathSegment(sessionId, 'GET /api/session/{id}')}`;
  return asIdentifiedRecord(await client.get(path), 'GET /api/session/{id}');
}

export interface CreateSessionInput {
  /** 续接父会话 id（能力清单 §1「创建/续接」——续接 = 携带 parentID 派生子会话） */
  parentID?: string;
  title?: string;
}

/** POST /api/session — 创建/续接会话 */
export async function createSession(client: OpencodeClient, input: CreateSessionInput = {}): Promise<SessionRecord> {
  const body: Record<string, unknown> = {};
  if (input.parentID !== undefined) body['parentID'] = input.parentID;
  if (input.title !== undefined) body['title'] = input.title;
  return asIdentifiedRecord(await client.post('/api/session', body), 'POST /api/session');
}

/**
 * POST /api/session/{id}/prompt — 对既有会话发提示（断点续接驱动的基础）。
 * body 形态按 opencode prompt 约定 {parts:[{type:'text',text}]}；实调偏差由读回/事件流校验兜底。
 */
export function promptSession(client: OpencodeClient, sessionId: string, text: string): Promise<unknown> {
  const path = `/api/session/${encodePathSegment(sessionId, 'POST /api/session/{id}/prompt')}/prompt`;
  return client.post(path, { parts: [{ type: 'text', text }] });
}

/** POST /api/session/{id}/fork — 分叉会话（会话分支试验） */
export function forkSession(client: OpencodeClient, sessionId: string, message?: string): Promise<unknown> {
  const path = `/api/session/${encodePathSegment(sessionId, 'POST /api/session/{id}/fork')}/fork`;
  return client.post(path, message === undefined ? {} : { message });
}

/** POST /api/session/{id}/compact — 压缩上下文（长会话爆窗治理；压缩后上下文有损） */
export function compactSession(client: OpencodeClient, sessionId: string): Promise<unknown> {
  const path = `/api/session/${encodePathSegment(sessionId, 'POST /api/session/{id}/compact')}/compact`;
  return client.post(path);
}

/** POST /api/session/{id}/interrupt — 中断会话（派单卡死的处置手段，01 §2.5） */
export function interruptSession(client: OpencodeClient, sessionId: string): Promise<unknown> {
  const path = `/api/session/${encodePathSegment(sessionId, 'POST /api/session/{id}/interrupt')}/interrupt`;
  return client.post(path);
}

/**
 * DELETE /api/session/{id} — 删除单个会话（批量归档清理的执行原语，01 §2.5）。
 * ⚠️ 破坏性且不可逆：调用方（tools/oc-session.ts）必须先按年龄/大小生成清单
 * → 确认闸门（pending-confirm 卡）→ 才允许走到这里。
 */
export function deleteSession(client: OpencodeClient, sessionId: string): Promise<unknown> {
  const path = `/api/session/${encodePathSegment(sessionId, 'DELETE /api/session/{id}')}`;
  return client.delete(path);
}
