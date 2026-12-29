/**
 * opencode/endpoints/experimental.ts — experimental 域薄封装占位（能力清单 §9 + 任务书）。
 *
 * 口径（01 §2.9 / 坑防御 #8）：experimental 端点调用结果一律标注不稳，
 * 关键路径不依赖。所有函数返回 ExperimentalResult（structural 标注），
 * 调用方（tools 层）须把标注透传到工具返回值与台账 meta。
 *
 * automation = opencode 内置定时任务（定时观测挂点，P2+ 按需）；
 * machine    = 远程机器管理（跨机 transport 官方挂点，等节点池拍板）；
 * worktree   = 官方 worktree 管理（多任务隔离挂点，P2+ 按需）。
 *
 * TODO(P2+)：machine file/list/read/ticket/link 详单、automation 字段语义，
 * 待节点池拍板与实拉 OpenAPI 详单后再补全类型化参数——当前仅路径级占位。
 */

import type { OpencodeClient } from '../client.js';
import { asArray, encodePathSegment } from './shared.js';

export interface ExperimentalResult<T> {
  experimental: true;
  endpoint: string;
  data: T;
  note: string;
}

export function experimentalResult<T>(endpoint: string, data: T, note?: string): ExperimentalResult<T> {
  return {
    experimental: true,
    endpoint,
    data,
    note: note ?? 'experimental 端点，结果不稳（坑防御 #8）：关键路径不依赖，仅供观测',
  };
}

// ---------------------------------------------------------------------------
// automation（/api/experimental/automation）
// ---------------------------------------------------------------------------

/** GET /api/experimental/automation — 定时任务清单 */
export async function listAutomations(client: OpencodeClient): Promise<ExperimentalResult<unknown[]>> {
  const path = '/api/experimental/automation';
  const endpoint = 'GET /api/experimental/automation';
  return experimentalResult(endpoint, asArray(await client.get(path), endpoint));
}

/** POST /api/experimental/automation — 创建定时任务（字段语义待 P2+ 实锤） */
export async function createAutomation(client: OpencodeClient, input: Record<string, unknown>): Promise<ExperimentalResult<unknown>> {
  const endpoint = 'POST /api/experimental/automation';
  return experimentalResult(endpoint, await client.post('/api/experimental/automation', input));
}

/** POST /api/experimental/automation/{id}/run — 立即触发一次 */
export async function runAutomation(client: OpencodeClient, id: string): Promise<ExperimentalResult<unknown>> {
  const path = `/api/experimental/automation/${encodePathSegment(id, 'automation.run')}/run`;
  return experimentalResult(`POST /api/experimental/automation/{id}/run`, await client.post(path));
}

/** POST /api/experimental/automation/{id}/pause — 暂停 */
export async function pauseAutomation(client: OpencodeClient, id: string): Promise<ExperimentalResult<unknown>> {
  const path = `/api/experimental/automation/${encodePathSegment(id, 'automation.pause')}/pause`;
  return experimentalResult(`POST /api/experimental/automation/{id}/pause`, await client.post(path));
}

/** POST /api/experimental/automation/{id}/resume — 恢复 */
export async function resumeAutomation(client: OpencodeClient, id: string): Promise<ExperimentalResult<unknown>> {
  const path = `/api/experimental/automation/${encodePathSegment(id, 'automation.resume')}/resume`;
  return experimentalResult(`POST /api/experimental/automation/{id}/resume`, await client.post(path));
}

// ---------------------------------------------------------------------------
// machine（/api/experimental/machine —— 跨机 transport 官方挂点，远期）
// ---------------------------------------------------------------------------

/** GET /api/experimental/machine — 机器清单 */
export async function listMachines(client: OpencodeClient): Promise<ExperimentalResult<unknown[]>> {
  const path = '/api/experimental/machine';
  const endpoint = 'GET /api/experimental/machine';
  return experimentalResult(endpoint, asArray(await client.get(path), endpoint));
}

// TODO(P2+)：POST /machine、machine/{name}/file/list/read/ticket、machine/link —— 等节点池拍板

// ---------------------------------------------------------------------------
// usage（/api/experimental/usage/limits —— 套餐用量额度，429 预警挂点）
// ---------------------------------------------------------------------------

/** GET /api/experimental/usage/limits — 用量额度观测（01 §2.1「429 预警挂点」） */
export async function getUsageLimits(client: OpencodeClient): Promise<ExperimentalResult<unknown>> {
  const endpoint = 'GET /api/experimental/usage/limits';
  return experimentalResult(endpoint, await client.get('/api/experimental/usage/limits'));
}

// ---------------------------------------------------------------------------
// worktree（/api/worktree —— 官方 worktree 管理，多任务隔离挂点）
// ---------------------------------------------------------------------------

/** GET /api/worktree — worktree 清单 */
export async function listWorktrees(client: OpencodeClient): Promise<ExperimentalResult<unknown[]>> {
  const path = '/api/worktree';
  const endpoint = 'GET /api/worktree';
  return experimentalResult(endpoint, asArray(await client.get(path), endpoint));
}

/** POST /api/worktree — 创建 worktree（字段语义待 P2+ 实锤） */
export async function createWorktree(client: OpencodeClient, input: Record<string, unknown>): Promise<ExperimentalResult<unknown>> {
  const endpoint = 'POST /api/worktree';
  return experimentalResult(endpoint, await client.post('/api/worktree', input));
}

/** POST /api/worktree/refresh — 刷新 worktree 状态 */
export async function refreshWorktrees(client: OpencodeClient): Promise<ExperimentalResult<unknown>> {
  const endpoint = 'POST /api/worktree/refresh';
  return experimentalResult(endpoint, await client.post('/api/worktree/refresh'));
}

/** DELETE /api/worktree/{id} — 删除 worktree（⚠️ 破坏性，调用方须过确认闸门） */
export async function deleteWorktree(client: OpencodeClient, id: string): Promise<ExperimentalResult<unknown>> {
  const path = `/api/worktree/${encodePathSegment(id, 'worktree.delete')}`;
  return experimentalResult(
    'DELETE /api/worktree/{id}',
    await client.delete(path),
    'experimental 端点且为破坏性操作：删除前须确认（03 §6.1 第 3 层闸门）',
  );
}
