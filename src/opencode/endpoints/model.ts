/**
 * opencode/endpoints/model.ts — 模型域薄封装（能力清单 §2 D1；P1-1）。
 *
 * 读：GET /api/provider（provider 清单）+ GET /api/model（model 清单）。
 * 写：默认模型切换不在此层——走 endpoints/config.writeConfigFiveStep（PATCH
 * /api/experimental/config 写 model 段 + reload，坑防御 #4），由 tools/oc-model.ts 编排。
 * 用量额度：GET /api/experimental/usage/limits 归 experimental.ts（experimental 标注）。
 */

import type { OpencodeClient } from '../client.js';
import { asNamedRecordList } from './shared.js';

/** GET /api/provider — provider 清单（含当前默认模型标注，字段形状原样透传） */
export async function listProviders(client: OpencodeClient): Promise<Array<{ name: string; raw: Record<string, unknown> }>> {
  return asNamedRecordList(await client.get('/api/provider'), 'GET /api/provider', ['name', 'id']);
}

/** GET /api/model — model 清单（模型 id 形如 provider/model，name 候选 id/name） */
export async function listModels(client: OpencodeClient): Promise<Array<{ name: string; raw: Record<string, unknown> }>> {
  return asNamedRecordList(await client.get('/api/model'), 'GET /api/model', ['id', 'name']);
}
