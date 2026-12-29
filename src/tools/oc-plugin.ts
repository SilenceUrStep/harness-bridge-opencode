/**
 * tools/oc-plugin.ts — oc_plugin 插件管理工具（01 §2.3 D3；P1-1 任务书）。
 *
 * 四档能力（读直通 / 写确认 / 破坏性强制两段）：
 * - list（默认，读直通）：插件清单（GET /api/plugin，含加载状态）
 * - check（读直通）：更新检查（POST /api/plugin/check——仅查询无状态写入）
 * - update（写，需确认）：POST /api/plugin/update；执行后跑 verifyOpencodeBin
 *   符号链接自检（坑防御 #2：npm 同名 bin 卸载连带）并在结果中提示
 * - remove（破坏性，强制两段式）：CLI plugin remove；affects 实拉插件名+版本清单；
 *   执行后同样跑 bin 自检
 *
 * 依赖规则：tools/ → opencode/endpoints + opencode/cli（remove 走 CLI）+ mgmt-gate。
 */

import { Type, type Static } from '@sinclair/typebox';
import { checkPluginUpdates, listPlugins, updatePlugins } from '../opencode/endpoints/plugin.js';
import { mgmtConfirmParams, runMgmtWrite } from './mgmt-gate.js';
import type { OcToolDeps } from './types.js';

export const OC_PLUGIN_TOOL_NAME = 'oc_plugin';

export const ocPluginParameters = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal('list'), Type.Literal('check'), Type.Literal('update'), Type.Literal('remove')], {
      description:
        'list = 插件清单（默认值，读直通）；check = 更新检查（读直通）；' +
        'update = 插件更新（写，需确认，更新后 bin 符号链接自检）；remove = 插件移除（破坏性，强制两段式，走 CLI）',
    }),
  ),
  plugins: Type.Optional(
    Type.Array(Type.String(), {
      description: 'update/remove 目标插件名（remove 必填 ≥1 个；update 缺省 = 全部）',
    }),
  ),
  ...mgmtConfirmParams,
});

export type OcPluginParams = Static<typeof ocPluginParameters>;

function tail(text: string, max = 300): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

/** 从插件原始记录容错提取版本（raw.version / raw.package?.version） */
export function extractPluginVersion(raw: Record<string, unknown>): string {
  const direct = raw['version'];
  if (typeof direct === 'string' && direct !== '') return direct;
  const nested = raw['package'] as Record<string, unknown> | undefined;
  const nestedVersion = nested?.['version'];
  if (typeof nestedVersion === 'string' && nestedVersion !== '') return nestedVersion;
  return '(版本未知)';
}

// ---------------------------------------------------------------------------
// 读档：清单 / 更新检查（直通）
// ---------------------------------------------------------------------------

export interface OcPluginListResult {
  action: 'list';
  count: number;
  plugins: Array<{ name: string; version: string; raw: Record<string, unknown> }>;
  note: string;
}

export async function listPluginTier(deps: OcToolDeps, config: unknown): Promise<OcPluginListResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const plugins = await listPlugins(client);
  return {
    action: 'list',
    count: plugins.length,
    plugins: plugins.map((plugin) => ({ name: plugin.name, version: extractPluginVersion(plugin.raw), raw: plugin.raw })),
    note: '清单含加载状态（原始记录透传）；更新后/移除后以 oc_plugin list 复核加载状态',
  };
}

export interface OcPluginCheckResult {
  action: 'check';
  data: unknown;
  note: string;
}

export async function checkPluginTier(deps: OcToolDeps, config: unknown): Promise<OcPluginCheckResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const data = await checkPluginUpdates(client);
  return {
    action: 'check',
    data,
    note: '更新检查仅查询无状态写入（POST /api/plugin/check）；有新版可挂定时任务→微信通知（01 §2.3）',
  };
}

// ---------------------------------------------------------------------------
// 写档：update（需确认）/ remove（破坏性，强制两段）
// ---------------------------------------------------------------------------

export interface OcPluginWriteResult {
  action: 'update' | 'remove';
  confirmed?: true;
  cardId?: string;
  pendingConfirm?: { action: string; affects: string[]; confirmToken: string };
  notes?: string[];
  [key: string]: unknown;
}

async function updatePluginTier(
  deps: OcToolDeps,
  config: unknown,
  params: OcPluginParams,
): Promise<OcPluginWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const targets = Array.isArray(params.plugins) ? params.plugins.map((name) => name.trim()).filter((name) => name !== '') : [];
  const affects = targets.length > 0 ? targets.map((name) => `插件「${name}」将更新到最新版`) : ['全部插件将更新到最新版'];

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'plugin',
      action: `插件更新（POST /api/plugin/update：${targets.length > 0 ? targets.join(', ') : '全部'}）`,
      affects,
      destructive: false,
      digest: { plugins: targets },
      execute: async () => {
        const data = await updatePlugins(client, targets.length > 0 ? { plugins: targets } : undefined);
        // 坑防御 #2：update 后必须校验符号链接（npm 同名 bin 卸载连带）
        const binCheck = await rt.mgmt.verifyBin();
        return {
          updated: targets.length > 0 ? targets : 'all',
          data,
          binCheck,
          note: binCheck.ok
            ? `bin 自检通过（${binCheck.binPath} @ ${binCheck.version ?? '?'}）`
            : `⚠️ bin 自检未通过（坑防御 #2）：${binCheck.error}`,
        };
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'update');
}

/** remove：破坏性四类之一（CLI 通道），即使 confirm:'auto' 也强制两段式，affects 实拉插件名+版本 */
async function removePluginTier(
  deps: OcToolDeps,
  config: unknown,
  params: OcPluginParams,
): Promise<OcPluginWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const targets = Array.isArray(params.plugins) ? params.plugins.map((name) => name.trim()).filter((name) => name !== '') : [];
  if (targets.length === 0) {
    return { error: 'remove 需要 plugins 参数（要移除的插件名，至少 1 个；先 oc_plugin action:list 核对名称与版本）' };
  }
  const client = rt.mgmt.clientFactory();

  // 破坏性影响面实拉：逐个核对插件存在并取版本（不存在 → 显性报错，拒绝盲删）
  const installed = await listPlugins(client);
  const affects: string[] = [];
  for (const name of targets) {
    const found = installed.find((plugin) => plugin.name === name);
    if (found === undefined) {
      return {
        error: `插件「${name}」不在清单中（现有: ${installed.map((plugin) => plugin.name).join(', ') || '无'}）——拒绝盲删`,
      };
    }
    affects.push(`${name}@${extractPluginVersion(found.raw)} 将被移除（CLI plugin remove，不可逆）`);
  }

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'plugin',
      action: `插件移除（CLI plugin remove：${targets.join(', ')}）`,
      affects,
      destructive: true,
      digest: { plugins: targets },
      execute: async () => {
        const results: Array<{ plugin: string; code: number | null; output: string }> = [];
        for (const name of targets) {
          const run = await rt.mgmt.runCli(['plugin', 'remove', name]);
          results.push({ plugin: name, code: run.code, output: tail(run.stderr.trim() !== '' ? run.stderr : run.stdout) });
        }
        const failed = results.filter((item) => item.code !== 0);
        // 坑防御 #2：remove 后必须校验符号链接（同名包卸载连带删链接）
        const binCheck = await rt.mgmt.verifyBin();
        const payload: Record<string, unknown> = {
          removed: results,
          binCheck,
          note: binCheck.ok ? 'bin 自检通过' : `⚠️ bin 自检未通过（坑防御 #2）：${binCheck.error}`,
        };
        if (failed.length > 0) {
          payload['error'] = `插件移除部分失败：${failed.map((item) => `${item.plugin}(code=${item.code})`).join(', ')}`;
        }
        return payload;
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'remove');
}

function mapGate(
  gate: Awaited<ReturnType<typeof runMgmtWrite>>,
  action: 'update' | 'remove',
): OcPluginWriteResult | { error: string } {
  if ('error' in gate) return { error: gate.error };
  if (!gate.confirmed) {
    return {
      action,
      cardId: gate.cardId,
      pendingConfirm: gate.pendingConfirm,
      notes: [
        action === 'remove'
          ? '破坏性操作强制两段式：带 confirm:"auto" + 同 confirmToken 二次调用才执行'
          : '写操作已挂起（pending-confirm）：带 confirm:"auto" + 同 confirmToken 二次调用才执行',
        '执行后将跑 opencode bin 符号链接自检（坑防御 #2）',
      ],
    };
  }
  return { action, confirmed: true as const, cardId: gate.cardId, ...gate.result };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function ocPluginExecute(
  deps: OcToolDeps,
  params: OcPluginParams,
  config: unknown,
): Promise<OcPluginListResult | OcPluginCheckResult | OcPluginWriteResult | { error: string }> {
  const action = params.action ?? 'list';
  try {
    if (action === 'update') return await updatePluginTier(deps, config, params);
    if (action === 'remove') return await removePluginTier(deps, config, params);
    if (action === 'check') return await checkPluginTier(deps, config);
    return await listPluginTier(deps, config);
  } catch (err) {
    return { error: `oc_plugin ${action} 失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ocPluginExecutor(deps: OcToolDeps) {
  return (params: OcPluginParams, config: unknown) => ocPluginExecute(deps, params, config);
}
