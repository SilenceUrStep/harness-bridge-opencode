/**
 * opencode/endpoints/service.ts — 服务进程域薄封装（能力清单 §7）。
 *
 * 任务书 P0-P2 覆盖：GET /api/info 探活 + GET/PATCH project 工作区注册。
 * service start/stop/restart 走 CLI（restart 断所有在跑会话：先列受影响 running
 * 任务→确认→执行，01 §2.6，tools 层编排）；LaunchAgent 只查询不代管（边界外）。
 */

import type { OpencodeClient } from '../client.js';
import { asIdentifiedList } from './shared.js';

/** GET /api/info — 服务信息（探活数据源：HTTP 200 + 版本返回才判健康，03 §3.1） */
export function getServiceInfo(client: OpencodeClient): Promise<unknown> {
  return client.get('/api/info');
}

/** 从 /api/info 响应容错提取版本号（top-level version / info.version / opencode.version） */
export function extractServiceVersion(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const candidates: unknown[] = [
    record['version'],
    (record['info'] as Record<string, unknown> | undefined)?.['version'],
    (record['opencode'] as Record<string, unknown> | undefined)?.['version'],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return null;
}

export type ProjectRecord = { id: string } & Record<string, unknown>;

/** GET /api/project — 工作区注册清单 */
export async function listProjects(client: OpencodeClient): Promise<ProjectRecord[]> {
  return asIdentifiedList(await client.get('/api/project'), 'GET /api/project');
}

/** PATCH /api/project/{id} — 工作区注册信息更新 */
export function patchProject(client: OpencodeClient, projectId: string, patch: Record<string, unknown>): Promise<unknown> {
  return client.patch(`/api/project/${encodeURIComponent(projectId)}`, patch);
}
