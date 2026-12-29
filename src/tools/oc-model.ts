/**
 * tools/oc-model.ts — oc_model 模型管理工具（01 §2.1 D1；P1-1 任务书）。
 *
 * 三档能力（读直通 / 写确认）：
 * - list（默认，读直通）：provider 清单（GET /api/provider）+ model 清单（GET /api/model）
 *   + 当前默认模型（GET /api/config 提取）；usage:true 附带用量额度
 *   （GET /api/experimental/usage/limits，experimental 标注——429 预警挂点）
 * - switch-default（写，需确认）：默认模型切换 = PATCH /api/experimental/config 写 model 段
 *   + reload，复用 writeConfigFiveStep 五步流程（读→改→校验→写→reload+读回验证，
 *   写前自动 .bak.<ts>——坑防御 #4）；confirm 闸门走 mgmt-gate 两段式 token
 *
 * 依赖规则：tools/ → opencode/endpoints（HTTP 主通道）+ mgmt-gate；serve 不可用显性报错
 * （本工具无 CLI 降级语义）。
 */

import { Type, type Static } from '@sinclair/typebox';
import { listModels, listProviders } from '../opencode/endpoints/model.js';
import { getUsageLimits } from '../opencode/endpoints/experimental.js';
import { readConfig, writeConfigFiveStep, ConfigWriteError } from '../opencode/endpoints/config.js';
import { extractDefaultModel } from './oc-status.js';
import { mgmtConfirmParams, runMgmtWrite } from './mgmt-gate.js';
import type { OcToolDeps } from './types.js';

export const OC_MODEL_TOOL_NAME = 'oc_model';

export const ocModelParameters = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal('list'), Type.Literal('switch-default')], {
      description: 'list = 清单+当前默认（默认值，读直通）；switch-default = 默认模型切换（写，需确认）',
    }),
  ),
  model: Type.Optional(
    Type.String({ description: 'switch-default：目标模型（provider/model 形态，如 tencenttokenplan/glm-5.3-flash）' }),
  ),
  usage: Type.Optional(
    Type.Boolean({ description: 'list 模式附带用量额度观测（GET /api/experimental/usage/limits，experimental 标注）' }),
  ),
  ...mgmtConfirmParams,
});

export type OcModelParams = Static<typeof ocModelParameters>;

// ---------------------------------------------------------------------------
// 读档：清单 + 当前默认（直通，无副作用）
// ---------------------------------------------------------------------------

export interface OcModelListResult {
  action: 'list';
  providers: Array<{ name: string; raw: Record<string, unknown> }>;
  models: Array<{ name: string; raw: Record<string, unknown> }>;
  defaultModel: { model: string | null; note: string };
  usage?: { experimental: true; endpoint: string; data: unknown; note: string };
  notes: string[];
}

export async function listModelTier(
  deps: OcToolDeps,
  config: unknown,
  includeUsage: boolean,
): Promise<OcModelListResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const notes: string[] = [];

  const providers = await listProviders(client);
  const models = await listModels(client);

  let defaultModel: string | null = null;
  try {
    defaultModel = extractDefaultModel(await readConfig(client));
  } catch (err) {
    notes.push(`当前默认模型读取失败（GET /api/config）：${err instanceof Error ? err.message : String(err)}`);
  }

  const result: OcModelListResult = {
    action: 'list',
    providers,
    models,
    defaultModel: {
      model: defaultModel,
      note: defaultModel === null ? '未取得当前默认模型（见 notes）' : '当前默认模型（GET /api/config 顶层 model 段）',
    },
    notes,
  };

  if (includeUsage) {
    try {
      const usage = await getUsageLimits(client);
      result.usage = {
        experimental: true,
        endpoint: usage.endpoint,
        data: usage.data,
        note: usage.note,
      };
    } catch (err) {
      notes.push(`用量额度读取失败（GET /api/experimental/usage/limits）：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 写档：默认模型切换（五步写 + confirm 闸门）
// ---------------------------------------------------------------------------

export interface OcModelSwitchResult {
  action: 'switch-default';
  confirmed?: true;
  cardId?: string;
  switchedTo?: string;
  backupPath?: string;
  appliedLeafPaths?: string[];
  experimental?: true;
  note?: string;
  pendingConfirm?: { action: string; affects: string[]; confirmToken: string };
  notes?: string[];
}

export async function switchDefaultModel(
  deps: OcToolDeps,
  config: unknown,
  params: OcModelParams,
): Promise<OcModelSwitchResult | { error: string }> {
  const rt = deps.runtime(config);
  const model = typeof params.model === 'string' ? params.model.trim() : '';
  if (model === '') {
    return { error: 'switch-default 需要 model 参数（目标模型，provider/model 形态）' };
  }
  const client = rt.mgmt.clientFactory();

  let currentModel: string | null = null;
  try {
    currentModel = extractDefaultModel(await readConfig(client));
  } catch {
    currentModel = null; // 当前值只用于影响面描述，读取失败不阻断（标注「未知」）
  }

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'model',
      action: `切换默认模型 → ${model}（PATCH /api/experimental/config 写 model 段 + reload，五步流程）`,
      affects: [`默认模型：${currentModel ?? '(未知)'} → ${model}（写前自动 .bak.<ts> 备份）`],
      destructive: false,
      digest: { model },
      execute: async () => {
        try {
          const result = await writeConfigFiveStep(client, { patch: { model }, backupDir: rt.mgmt.backupDir });
          return {
            switchedTo: model,
            backupPath: result.backupPath,
            appliedLeafPaths: result.appliedLeafPaths,
            experimental: true as const,
            note: '默认模型切换走 experimental config 端点（坑防御 #8）；五步流程已 reload + 读回验证',
          };
        } catch (err) {
          if (err instanceof ConfigWriteError) {
            return {
              error: `${err.message}｜可从备份回滚：${err.backupPath ?? '(未落盘)'}`,
            };
          }
          throw err;
        }
      },
    },
    params.confirm,
    params.confirmToken,
  );

  if ('error' in gate) return { error: gate.error };
  if (!gate.confirmed) {
    return {
      action: 'switch-default' as const,
      cardId: gate.cardId,
      pendingConfirm: gate.pendingConfirm,
      notes: [
        '写操作已挂起（pending-confirm）：带 confirm:"auto" + 同 confirmToken 二次调用才执行',
        '执行走五步写流程（读→改→校验→写→reload+读回验证），写前自动备份',
      ],
    };
  }
  return { action: 'switch-default' as const, confirmed: true, cardId: gate.cardId, ...gate.result };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function ocModelExecute(
  deps: OcToolDeps,
  params: OcModelParams,
  config: unknown,
): Promise<OcModelListResult | OcModelSwitchResult | { error: string }> {
  const action = params.action ?? 'list';
  try {
    if (action === 'switch-default') {
      return await switchDefaultModel(deps, config, params);
    }
    return await listModelTier(deps, config, params.usage === true);
  } catch (err) {
    return { error: `oc_model ${action} 失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ocModelExecutor(deps: OcToolDeps) {
  return (params: OcModelParams, config: unknown) => ocModelExecute(deps, params, config);
}
