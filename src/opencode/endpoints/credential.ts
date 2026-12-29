/**
 * opencode/endpoints/credential.ts — 凭证域薄封装（能力清单 §2）。
 *
 * 任务书 P0-P2 覆盖：list / switch（activate）。
 * 完整 CRUD（POST 创建、PATCH/DELETE）属凭证轮换（D1 批次，oc_auth）按需补齐；
 * auth login/logout 走 CLI（OAuth/device flow 需人工参与，01 §2.1）。
 *
 * ⚠️ 输出脱敏边界（01 §2 通用约束⑤）：凡涉凭证的字段只留尾 4 位——
 * 由 core/redact.ts 统一出口在 tools 层执行，本层原样返回原始记录。
 */

import type { OpencodeClient } from '../client.js';
import { asIdentifiedList, encodePathSegment, type IdentifiedRecord } from './shared.js';

export type CredentialRecord = IdentifiedRecord;

/** GET /api/credential — 凭证清单（含 provider/健康状态） */
export async function listCredentials(client: OpencodeClient): Promise<CredentialRecord[]> {
  return asIdentifiedList(await client.get('/api/credential'), 'GET /api/credential');
}

/**
 * POST /api/credential/{id}/activate — 切换激活凭证（switch）。
 * 路径按 2026-12-25 实拉 OpenAPI 口径（能力清单 §2「activate」）；
 * CLI 等价通道 `auth switch` 由 tools 层在 serve 不可用时降级调用（cli.ts）。
 */
export function activateCredential(client: OpencodeClient, credentialId: string): Promise<unknown> {
  const path = `/api/credential/${encodePathSegment(credentialId, 'POST /api/credential/{id}/activate')}/activate`;
  return client.post(path);
}
