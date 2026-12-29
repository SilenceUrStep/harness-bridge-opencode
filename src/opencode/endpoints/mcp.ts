/**
 * opencode/endpoints/mcp.ts — MCP 域薄封装（能力清单 §3）。
 *
 * 任务书 P0-P2 覆盖：GET /api/mcp 状态 + PUT/DELETE connect/disconnect。
 *
 * ⚠️ 坑防御 #1（03 §3.4）：`mcp list` 假阴性（12-20 实锤）——本域的连接状态
 * 只是「状态观察」，健康结论必须以 health.ts probeMcpTool 实调一次工具为准
 * （pitfalls.resolveMcpHealth 是唯一合法结论出口）。
 *
 * MCP 配置的新增/删除写在 opencode.jsonc：必须走 config.ts 五步写流程 + reload，
 * 不允许裸改（坑防御 #4）。
 */

import type { OpencodeClient } from '../client.js';
import { experimentalResult, type ExperimentalResult } from './experimental.js';
import { asNamedRecordList, encodePathSegment } from './shared.js';

export interface McpServerStatus {
  /** 服务端名（GET /api/mcp 清单里的定位键） */
  name: string;
  /** 原始记录（status/connected/enabled 等字段形状未实锤，原样透传） */
  raw: Record<string, unknown>;
}

/** GET /api/mcp — MCP 清单与连接状态（数组或 {名: 状态} 字典两种形态都归一化） */
export async function listMcpServers(client: OpencodeClient): Promise<McpServerStatus[]> {
  const items = asNamedRecordList(await client.get('/api/mcp'), 'GET /api/mcp', ['name', 'server', 'id']);
  return items.map((item) => ({ name: item.name, raw: item.raw }));
}

/**
 * PUT /api/experimental/mcp/{server} — 连接/启用单个 MCP server（connect）。
 * experimental 端点：结果带标注（坑防御 #8）。
 */
export async function connectMcpServer(
  client: OpencodeClient,
  server: string,
  config?: Record<string, unknown>,
): Promise<ExperimentalResult<unknown>> {
  const path = `/api/experimental/mcp/${encodePathSegment(server, 'PUT /api/experimental/mcp/{server}')}`;
  const data = await client.put(path, config ?? {});
  return experimentalResult('PUT /api/experimental/mcp/{server}', data, 'MCP connect 为 experimental 端点（坑防御 #8）：调用后以 probeMcpTool 实调复核');
}

/** DELETE /api/experimental/mcp/{server} — 断开单个 MCP server（disconnect） */
export async function disconnectMcpServer(client: OpencodeClient, server: string): Promise<ExperimentalResult<unknown>> {
  const path = `/api/experimental/mcp/${encodePathSegment(server, 'DELETE /api/experimental/mcp/{server}')}`;
  return experimentalResult('DELETE /api/experimental/mcp/{server}', await client.delete(path));
}
