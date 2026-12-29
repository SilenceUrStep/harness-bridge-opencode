/**
 * opencode/endpoints/asset.ts — 资产域薄封装（能力清单 §5：API 全只读）。
 *
 * 任务书 P0-P2 覆盖：agent/command/skill/rules 只读盘点。
 *
 * 关键边界（01 §2.4）：
 * - 资产写操作无 API——走文件系统 .opencode/{agent,command,skills}/（D4 批次的
 *   dry-run→apply→只读比对专属流程），本层绝不提供假的「写 API」
 * - cwd 决定命令加载（坑防御 #2）：盘点结果必须按 workspace 分别验证
 *
 * rules：能力清单域 5 无 rules 只读 API（rules/ 仅目录资产）——
 * TODO(D4)：rules 盘点走文件系统扫描（.opencode/rules/），此处刻意不提供假封装。
 */

import type { OpencodeClient } from '../client.js';
import { experimentalResult, type ExperimentalResult } from './experimental.js';
import { asNamedRecordList, encodePathSegment, type NamedRecord } from './shared.js';

/** GET /api/agent — agent 清单（只读；标签 agent 引用的存在性校验挂点） */
export async function listAgents(client: OpencodeClient): Promise<NamedRecord[]> {
  return asNamedRecordList(await client.get('/api/agent'), 'GET /api/agent', ['name', 'id']);
}

/**
 * agent 引用存在性校验（P0-1 延期项落地：03 §4.1「agent 引用必须存在于
 * 该标签 cwd 对应 workspace 的 agent 盘点清单」）。
 * 注意：GET /api/agent 是「当前 serve 会话视角」的清单；跨 workspace 粒度的
 * 逐一验证由 D4 文件盘点补全（cwd 决定加载）。
 */
export async function agentExists(client: OpencodeClient, agent: string): Promise<boolean> {
  const agents = await listAgents(client);
  return agents.some((item) => item.name === agent);
}

/** GET /api/agent/{id} — agent 详情（只读） */
export function getAgent(client: OpencodeClient, agent: string): Promise<unknown> {
  return client.get(`/api/agent/${encodePathSegment(agent, 'GET /api/agent/{id}')}`);
}

/** GET /api/command — command 清单（只读；可见性按 workspace 验证，坑防御 #2） */
export async function listCommands(client: OpencodeClient): Promise<NamedRecord[]> {
  return asNamedRecordList(await client.get('/api/command'), 'GET /api/command', ['name', 'id']);
}

/** GET /api/skill — skill 清单（只读） */
export async function listSkills(client: OpencodeClient): Promise<NamedRecord[]> {
  return asNamedRecordList(await client.get('/api/skill'), 'GET /api/skill', ['name', 'id']);
}

/**
 * GET /api/experimental/skill/{id}/file/{path} — 读 skill 文件内容（experimental）。
 * 结果带 experimental 标注（坑防御 #8）。
 */
export async function getSkillFile(client: OpencodeClient, skill: string, filePath: string): Promise<ExperimentalResult<unknown>> {
  const path = `/api/experimental/skill/${encodePathSegment(skill, 'GET /api/experimental/skill/{id}/file/{path}')}/file/${encodePathSegment(filePath, 'GET /api/experimental/skill/{id}/file/{path}')}`;
  return experimentalResult('GET /api/experimental/skill/{id}/file/{path}', await client.get(path));
}

// TODO(D4)：rules 只读盘点（.opencode/rules/ 文件系统扫描 + 与 GET /api/agent 比对）
// TODO(D4)：资产分发（dry-run/apply/写后只读 API 比对）与写前备份——资产写无 API，纯文件操作
