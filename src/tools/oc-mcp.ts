/**
 * tools/oc-mcp.ts — oc_mcp MCP 管理工具（01 §2.2 D2；P1-1 任务书）。
 *
 * 五档能力（读直通 / 写确认 / 破坏性强制两段）：
 * - list（默认，读直通）：MCP 清单 + 连接状态（GET /api/mcp）。⚠️ list 状态只是
 *   「状态观察」，不作健康结论（坑防御 #1）——健康结论以 oc_status probe 档实调为准
 * - connect（写，需确认）：PUT /api/experimental/mcp/{server}（experimental 标注）
 * - disconnect（破坏性，强制两段式）：DELETE /api/experimental/mcp/{server}，
 *   affects 实拉该 server 的 list 状态
 * - config-add（写，需确认）：MCP 配置新增 = 五步写流程 patch mcp 段 + reload
 * - config-remove（写，需确认）：MCP 配置删除 = 五步写 patch 置 null；服务端若把
 *   null 解释为删除，读回严格比对会误报——追加一次只读复核（键缺失/null 即成功）
 *
 * 依赖规则：tools/ → opencode/endpoints + mgmt-gate；serve 不可用显性报错（无 CLI 降级语义）。
 */

import { Type, type Static } from '@sinclair/typebox';
import { connectMcpServer, disconnectMcpServer, listMcpServers } from '../opencode/endpoints/mcp.js';
import { ConfigWriteError, getValueAtPath, readConfig, writeConfigFiveStep } from '../opencode/endpoints/config.js';
import { extractMcpListStatus } from './oc-status.js';
import { mgmtConfirmParams, runMgmtWrite } from './mgmt-gate.js';
import type { OcToolDeps } from './types.js';

export const OC_MCP_TOOL_NAME = 'oc_mcp';

export const ocMcpParameters = Type.Object({
  action: Type.Optional(
    Type.Union(
      [Type.Literal('list'), Type.Literal('connect'), Type.Literal('disconnect'), Type.Literal('config-add'), Type.Literal('config-remove')],
      {
        description:
          'list = 清单+连接状态（默认值，读直通，不作健康结论）；connect/disconnect = 单 server 启停' +
          '（写需确认/破坏性强制两段）；config-add/config-remove = 改 opencode.jsonc mcp 段（五步写，需确认）',
      },
    ),
  ),
  server: Type.Optional(Type.String({ description: 'MCP server 名（connect/disconnect/config-add/config-remove 必填）' })),
  serverConfig: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description: 'config-add：该 server 的 opencode.jsonc mcp 配置段（如 {type:"remote",url:...}）',
    }),
  ),
  ...mgmtConfirmParams,
});

export type OcMcpParams = Static<typeof ocMcpParameters>;

function requireServer(params: OcMcpParams): string | null {
  const server = typeof params.server === 'string' ? params.server.trim() : '';
  return server === '' ? null : server;
}

// ---------------------------------------------------------------------------
// 读档：清单 + 连接状态（直通）
// ---------------------------------------------------------------------------

export interface OcMcpListResult {
  action: 'list';
  count: number;
  servers: Array<{ name: string; status: string | null; raw: Record<string, unknown> }>;
  note: string;
}

export async function listMcpTier(deps: OcToolDeps, config: unknown): Promise<OcMcpListResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const servers = await listMcpServers(client);
  return {
    action: 'list',
    count: servers.length,
    servers: servers.map((server) => ({ name: server.name, status: extractMcpListStatus(server.raw), raw: server.raw })),
    note: '连接状态仅是 list 观察，不作健康结论（坑防御 #1：mcp list 假阴性）——以 oc_status probe:true 实调复核',
  };
}

// ---------------------------------------------------------------------------
// 写档：connect / disconnect / config-add / config-remove
// ---------------------------------------------------------------------------

export interface OcMcpWriteResult {
  action: 'connect' | 'disconnect' | 'config-add' | 'config-remove';
  confirmed?: true;
  cardId?: string;
  pendingConfirm?: { action: string; affects: string[]; confirmToken: string };
  notes?: string[];
  [key: string]: unknown;
}

async function connectServer(
  deps: OcToolDeps,
  config: unknown,
  params: OcMcpParams,
): Promise<OcMcpWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const server = requireServer(params);
  if (server === null) return { error: 'connect 需要 server 参数（目标 MCP server 名）' };
  const client = rt.mgmt.clientFactory();

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'mcp',
      action: `连接 MCP server「${server}」（PUT /api/experimental/mcp/{server}）`,
      affects: [`MCP server「${server}」将被连接/启用（experimental 端点）`],
      destructive: false,
      digest: { server, serverConfig: params.serverConfig ?? null },
      execute: async () => {
        const result = await connectMcpServer(client, server, params.serverConfig);
        return {
          connected: server,
          experimental: true as const,
          endpoint: result.endpoint,
          data: result.data,
          note: 'connect 为 experimental 端点（坑防御 #8）；连接状态不作健康结论，用 oc_status probe:true 实调复核',
        };
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'connect');
}

/** disconnect：破坏性四类之一，即使 confirm:'auto' 也强制两段式（affects 实拉 list 状态） */
async function disconnectServer(
  deps: OcToolDeps,
  config: unknown,
  params: OcMcpParams,
): Promise<OcMcpWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const server = requireServer(params);
  if (server === null) return { error: 'disconnect 需要 server 参数（目标 MCP server 名）' };
  const client = rt.mgmt.clientFactory();

  // 破坏性影响面实拉：该 server 必须在清单中（不在 → 显性报错，拒绝盲删）
  const servers = await listMcpServers(client);
  const target = servers.find((item) => item.name === server);
  if (target === undefined) {
    return { error: `MCP server「${server}」不在清单中（现有: ${servers.map((item) => item.name).join(', ') || '无'}）——拒绝盲删` };
  }
  const status = extractMcpListStatus(target.raw);

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'mcp',
      action: `断开 MCP server「${server}」（DELETE /api/experimental/mcp/{server}）`,
      affects: [
        `MCP server「${server}」（list 状态: ${status ?? '未知'}）——断开后不可用，直至重新 connect`,
      ],
      destructive: true,
      digest: { server },
      execute: async () => {
        const result = await disconnectMcpServer(client, server);
        return {
          disconnected: server,
          experimental: true as const,
          endpoint: result.endpoint,
          data: result.data,
          note: '断开为破坏性操作（已过两段式确认）；复核用 oc_status probe:true 实调',
        };
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'disconnect');
}

/** config-add：MCP 配置新增（五步写流程，坑防御 #4） */
async function addServerConfig(
  deps: OcToolDeps,
  config: unknown,
  params: OcMcpParams,
): Promise<OcMcpWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const server = requireServer(params);
  if (server === null) return { error: 'config-add 需要 server 参数（MCP server 名）' };
  if (params.serverConfig === undefined || params.serverConfig === null || typeof params.serverConfig !== 'object') {
    return { error: 'config-add 需要 serverConfig 参数（该 server 的 mcp 配置段对象）' };
  }
  const serverConfig = params.serverConfig as Record<string, unknown>;
  const client = rt.mgmt.clientFactory();

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'mcp',
      action: `MCP 配置新增「${server}」（五步写 opencode.jsonc mcp 段 + reload）`,
      affects: [`opencode.jsonc mcp 段新增「${server}」（写前自动 .bak.<ts> 备份，reload 后读回验证）`],
      destructive: false,
      digest: { server, serverConfig },
      execute: async () => {
        try {
          const result = await writeConfigFiveStep(client, {
            patch: { mcp: { [server]: serverConfig } },
            backupDir: rt.mgmt.backupDir,
          });
          return {
            added: server,
            backupPath: result.backupPath,
            appliedLeafPaths: result.appliedLeafPaths,
            experimental: true as const,
            note: 'MCP 配置写走 experimental config 端点（坑防御 #4/#8）；连接复核用 oc_status probe:true',
          };
        } catch (err) {
          if (err instanceof ConfigWriteError) {
            return { error: `${err.message}｜可从备份回滚：${err.backupPath ?? '(未落盘)'}` };
          }
          throw err;
        }
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'config-add');
}

/**
 * config-remove：MCP 配置删除（五步写 patch 置 null）。
 * 服务端可能把 null 解释为「删除键」——读回严格比对（null≠缺失）会误报，
 * 此时追加一次只读复核：键已缺失/null 即按成功收口（带说明）。
 */
async function removeServerConfig(
  deps: OcToolDeps,
  config: unknown,
  params: OcMcpParams,
): Promise<OcMcpWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const server = requireServer(params);
  if (server === null) return { error: 'config-remove 需要 server 参数（MCP server 名）' };
  const client = rt.mgmt.clientFactory();

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'mcp',
      action: `MCP 配置移除「${server}」（五步写 patch mcp.${server}=null + reload）`,
      affects: [`opencode.jsonc mcp 段「${server}」将被移除（patch 置 null；写前自动备份，reload 后读回验证）`],
      destructive: false,
      digest: { server },
      execute: async () => {
        try {
          const result = await writeConfigFiveStep(client, {
            patch: { mcp: { [server]: null } },
            backupDir: rt.mgmt.backupDir,
          });
          return {
            removed: server,
            backupPath: result.backupPath,
            appliedLeafPaths: result.appliedLeafPaths,
            note: '移除经五步流程读回验证（null 语义按服务端实际落盘值核对）',
          };
        } catch (err) {
          if (err instanceof ConfigWriteError && err.step === 'readBack') {
            // 读回误报排查：键已缺失/null = 服务端把 null 解释为删除，移除实际生效
            const actual = await readConfig(client);
            const current = getValueAtPath(actual, ['mcp', server]);
            if (current === undefined || current === null) {
              return {
                removed: server,
                note: '服务端把 null 解释为「删除键」：五步读回严格比对误报，只读复核确认键已不存在，移除生效',
                backupPath: err.backupPath,
              };
            }
            return { error: `${err.message}｜可从备份回滚：${err.backupPath ?? '(未落盘)'}` };
          }
          if (err instanceof ConfigWriteError) {
            return { error: `${err.message}｜可从备份回滚：${err.backupPath ?? '(未落盘)'}` };
          }
          throw err;
        }
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'config-remove');
}

function mapGate(
  gate: Awaited<ReturnType<typeof runMgmtWrite>>,
  action: 'connect' | 'disconnect' | 'config-add' | 'config-remove',
): OcMcpWriteResult | { error: string } {
  if ('error' in gate) return { error: gate.error };
  if (!gate.confirmed) {
    return {
      action,
      cardId: gate.cardId,
      pendingConfirm: gate.pendingConfirm,
      notes: [
        action === 'disconnect'
          ? '破坏性操作强制两段式：带 confirm:"auto" + 同 confirmToken 二次调用才执行'
          : '写操作已挂起（pending-confirm）：带 confirm:"auto" + 同 confirmToken 二次调用才执行',
      ],
    };
  }
  return { action, confirmed: true as const, cardId: gate.cardId, ...gate.result };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function ocMcpExecute(
  deps: OcToolDeps,
  params: OcMcpParams,
  config: unknown,
): Promise<OcMcpListResult | OcMcpWriteResult | { error: string }> {
  const action = params.action ?? 'list';
  try {
    if (action === 'connect') return await connectServer(deps, config, params);
    if (action === 'disconnect') return await disconnectServer(deps, config, params);
    if (action === 'config-add') return await addServerConfig(deps, config, params);
    if (action === 'config-remove') return await removeServerConfig(deps, config, params);
    return await listMcpTier(deps, config);
  } catch (err) {
    return { error: `oc_mcp ${action} 失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ocMcpExecutor(deps: OcToolDeps) {
  return (params: OcMcpParams, config: unknown) => ocMcpExecute(deps, params, config);
}
