/**
 * tools/oc-config.ts — oc_config 基础设置工具（01 §2.7 D7；P1-1 任务书）。
 *
 * 三档能力（读直通 / 写确认）：
 * - read（默认，读直通）：配置读取（GET /api/config，四层覆盖链合并后的生效值），
 *   输出经 redactRecord 脱敏（配置可能含 provider 密钥——脱敏红线②⑤）
 * - write（写，需确认）：五步写（writeConfigFiveStep：读→改→校验→写→reload+读回，
 *   写前自动 .bak.<ts>——坑防御 #4；铁律#69/#77 的制度化防御）
 * - drift（读直通）：配置漂移检测——全局 vs 工作区 diff（读多份配置文件对比：
 *   全局 ~/.config/opencode/opencode.jsonc|.json；工作区 <ws>/.opencode/opencode.jsonc|.json；
 *   JSONC 容错解析——去注释/尾逗号；叶子路径级 diff，值经脱敏后呈现）
 *
 * 依赖规则：tools/ → opencode/endpoints + core/redact + mgmt-gate；写走 serve HTTP，
 * serve 不可用显性报错（无 CLI 降级语义）；drift 纯文件只读，不依赖 serve。
 */

import { Type, type Static } from '@sinclair/typebox';
import { homedir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { collectLeafPaths, getValueAtPath, readConfig, writeConfigFiveStep, ConfigWriteError } from '../opencode/endpoints/config.js';
import { redactRecord } from '../core/redact.js';
import { mgmtConfirmParams, runMgmtWrite } from './mgmt-gate.js';
import type { OcToolDeps, OcToolsRuntime } from './types.js';

export const OC_CONFIG_TOOL_NAME = 'oc_config';

export const ocConfigParameters = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal('read'), Type.Literal('write'), Type.Literal('drift')], {
      description:
        'read = 生效配置（默认值，读直通，脱敏出口）；write = 配置写（五步流程，需确认）；' +
        'drift = 漂移检测（读直通：全局 vs 工作区配置文件 diff）',
    }),
  ),
  patch: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description: 'write：要合并进配置的补丁（对象深合并；数组/标量整体替换）',
    }),
  ),
  workspaces: Type.Optional(
    Type.Array(Type.String(), {
      description: 'drift：工作区目录清单（缺省 = 标签登记表中的 cwd 去重，上限 5）',
    }),
  ),
  globalConfigPath: Type.Optional(
    Type.String({ description: 'drift：全局配置文件路径（缺省 = ~/.config/opencode/opencode.jsonc|.json）' }),
  ),
  ...mgmtConfirmParams,
});

export type OcConfigParams = Static<typeof ocConfigParameters>;

// ---------------------------------------------------------------------------
// JSONC 容错解析（纯函数，独立单测）：字符串感知地去注释 + 尾逗号
// ---------------------------------------------------------------------------

/**
 * 去 JSONC 注释与尾逗号（字符串内 // 与 /* 不误伤；URL 如 http://x 不受影响）。
 * 解析失败由调用方显性报错（fail-loud），本函数不做静默兜底。
 */
export function stripJsonc(text: string): string {
  const out: string[] = [];
  let i = 0;
  const n = text.length;
  let inString = false;
  while (i < n) {
    const ch = text[i] as string;
    if (inString) {
      out.push(ch);
      if (ch === '\\') {
        out.push(text[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      out.push(' ');
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      out.push(' ');
      continue;
    }
    if (ch === ',') {
      // 前瞻：跳过空白与注释后若为 }/] 则丢弃尾逗号
      let j = i + 1;
      for (;;) {
        while (j < n && /\s/.test(text[j] as string)) j += 1;
        if (text[j] === '/' && text[j + 1] === '/') {
          while (j < n && text[j] !== '\n') j += 1;
          continue;
        }
        if (text[j] === '/' && text[j + 1] === '*') {
          const end = text.indexOf('*/', j + 2);
          j = end === -1 ? n : end + 2;
          continue;
        }
        break;
      }
      const next = text[j];
      if (next === '}' || next === ']') {
        i += 1;
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

/** 读 + 解析一份配置文件（.jsonc/.json 候选）；missing = 文件不存在 */
async function readConfigFile(paths: string[]): Promise<{ status: 'ok' | 'missing' | 'parse-error'; file: string | null; value: Record<string, unknown> | null; error: string | null }> {
  for (const path of paths) {
    if (!existsSync(path)) continue;
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      return { status: 'parse-error', file: path, value: null, error: `读取失败：${err instanceof Error ? err.message : String(err)}` };
    }
    try {
      const parsed: unknown = JSON.parse(stripJsonc(text));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 'parse-error', file: path, value: null, error: `顶层不是配置对象（${typeof parsed}）` };
      }
      return { status: 'ok', file: path, value: parsed as Record<string, unknown>, error: null };
    } catch (err) {
      return { status: 'parse-error', file: path, value: null, error: `JSONC 解析失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  return { status: 'missing', file: null, value: null, error: null };
}

// ---------------------------------------------------------------------------
// 读档：生效配置（直通，脱敏出口）
// ---------------------------------------------------------------------------

export interface OcConfigReadResult {
  action: 'read';
  config: unknown;
  note: string;
}

export async function readConfigTier(deps: OcToolDeps, config: unknown): Promise<OcConfigReadResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const raw = await readConfig(client);
  return {
    action: 'read',
    config: redactRecord(raw),
    note: '生效值（四层覆盖链合并后，GET /api/config）；输出已经 redactRecord 脱敏（凭证字段只留尾 4 位）',
  };
}

// ---------------------------------------------------------------------------
// 写档：五步写（需确认）
// ---------------------------------------------------------------------------

export interface OcConfigWriteResult {
  action: 'write';
  confirmed?: true;
  cardId?: string;
  pendingConfirm?: { action: string; affects: string[]; confirmToken: string };
  notes?: string[];
  [key: string]: unknown;
}

function leafPathsOf(patch: Record<string, unknown>): string[] {
  return collectLeafPaths(patch).map((path) => path.map((segment) => String(segment)).join('.'));
}

export async function writeConfigTier(
  deps: OcToolDeps,
  config: unknown,
  params: OcConfigParams,
): Promise<OcConfigWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  if (params.patch === undefined || params.patch === null || typeof params.patch !== 'object' || Object.keys(params.patch as Record<string, unknown>).length === 0) {
    return { error: 'write 需要非空 patch 参数（无变更不写——拒绝空跑五步流程制造台账噪音）' };
  }
  const patch = params.patch as Record<string, unknown>;
  const client = rt.mgmt.clientFactory();

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'config',
      action: `写入配置补丁（叶子路径: ${leafPathsOf(patch).join(', ')}）`,
      affects: [`opencode 配置叶子路径：${leafPathsOf(patch).join('；')}（五步流程，写前自动 .bak.<ts> 备份）`],
      destructive: false,
      digest: { patch },
      execute: async () => {
        try {
          const result = await writeConfigFiveStep(client, { patch, backupDir: rt.mgmt.backupDir });
          return {
            backupPath: result.backupPath,
            appliedLeafPaths: result.appliedLeafPaths,
            reloadOk: result.reloadOk,
            experimental: true as const,
            durationMs: result.durationMs,
            note: '五步写完成（读→改→校验→写→reload+读回验证，坑防御 #4）；experimental 端点标注（坑防御 #8）',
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

  if ('error' in gate) return { error: gate.error };
  if (!gate.confirmed) {
    return {
      action: 'write',
      cardId: gate.cardId,
      pendingConfirm: gate.pendingConfirm,
      notes: [
        '写操作已挂起（pending-confirm）：带 confirm:"auto" + 同 confirmToken 二次调用才执行',
        '执行走五步写流程（读→改→校验→写→reload+读回验证），写前自动备份，失败可从备份回滚',
      ],
    };
  }
  return { action: 'write', confirmed: true as const, cardId: gate.cardId, ...gate.result };
}

// ---------------------------------------------------------------------------
// 读档：漂移检测（直通，纯文件只读）
// ---------------------------------------------------------------------------

export interface DriftWorkspaceReport {
  workspace: string;
  status: 'ok' | 'missing' | 'parse-error';
  file: string | null;
  leafCount: number;
  /** 与全局配置差异的叶子路径（值已脱敏） */
  drifts: Array<{ path: string; global: unknown; workspace: unknown }>;
  error: string | null;
}

export interface OcConfigDriftResult {
  action: 'drift';
  global: { status: 'ok' | 'missing' | 'parse-error'; file: string | null; leafCount: number; error: string | null };
  workspaces: DriftWorkspaceReport[];
  driftCount: number;
  notes: string[];
}

/** 工作区清单解析：参数优先；缺省用标签登记表 cwd 去重（上限 5） */
export function resolveDriftWorkspaces(rt: OcToolsRuntime, explicit?: string[]): string[] | null {
  if (Array.isArray(explicit) && explicit.length > 0) {
    const cleaned = explicit.map((ws) => ws.trim()).filter((ws) => ws !== '');
    return cleaned.length > 0 ? cleaned : null;
  }
  const cwds = new Set<string>();
  for (const name of rt.tagLookup.names()) {
    const spec = rt.tagLookup.get(name);
    if (spec?.cwd !== null && spec?.cwd !== undefined && spec.cwd !== '') cwds.add(spec.cwd);
  }
  const list = [...cwds].slice(0, 5);
  return list.length > 0 ? list : null;
}

export async function driftConfigTier(
  deps: OcToolDeps,
  config: unknown,
  params: OcConfigParams,
): Promise<OcConfigDriftResult | { error: string }> {
  const rt = deps.runtime(config);
  const home = rt.mgmt.home ?? homedir();
  const globalPath =
    typeof params.globalConfigPath === 'string' && params.globalConfigPath.trim() !== ''
      ? params.globalConfigPath.trim()
      : null;
  const globalCandidates =
    globalPath !== null ? [globalPath] : [join(home, '.config', 'opencode', 'opencode.jsonc'), join(home, '.config', 'opencode', 'opencode.json')];

  const workspaces = resolveDriftWorkspaces(rt, params.workspaces);
  if (workspaces === null) {
    return { error: 'drift 需要 workspaces 参数（或标签登记表中存在 cwd——当前两者皆无）' };
  }

  const global = await readConfigFile(globalCandidates);
  const reports: DriftWorkspaceReport[] = [];
  let driftCount = 0;

  for (const ws of workspaces) {
    const local = await readConfigFile([join(ws, '.opencode', 'opencode.jsonc'), join(ws, '.opencode', 'opencode.json')]);
    if (local.status !== 'ok' || global.status !== 'ok' || local.value === null || global.value === null) {
      reports.push({
        workspace: ws,
        status: local.status === 'missing' ? 'missing' : local.status,
        file: local.file,
        leafCount: 0,
        drifts: [],
        error:
          local.status === 'parse-error'
            ? (local.error ?? '解析失败')
            : local.status === 'missing'
              ? `${ws}/.opencode/ 下无 opencode.jsonc|.json`
              : global.status !== 'ok'
                ? `全局配置不可用（${global.status}）：${global.error ?? ''}`
                : null,
      });
      continue;
    }

    // 叶子路径级 diff：并集路径逐个比对（局部多出的键/全局多出的键都算漂移）
    const globalLeaves = collectLeafPaths(global.value);
    const localLeaves = collectLeafPaths(local.value);
    const seen = new Set<string>();
    const drifts: Array<{ path: string; global: unknown; workspace: unknown }> = [];
    for (const path of [...globalLeaves, ...localLeaves]) {
      const key = path.join('.');
      if (seen.has(key)) continue;
      seen.add(key);
      const globalValue = getValueAtPath(global.value, path);
      const localValue = getValueAtPath(local.value, path);
      if (JSON.stringify(globalValue) !== JSON.stringify(localValue)) {
        // 比对值经脱敏（配置可能含凭证——脱敏红线②⑤）；redactRecord 按 key 脱敏，
        // 裸值无 key 上下文会穿透——故以叶子 key 包一层再取回
        const leafKey = path[path.length - 1] ?? key;
        const redactLeaf = (value: unknown): unknown =>
          value === undefined ? null : (redactRecord({ [leafKey]: value }) as Record<string, unknown>)[leafKey];
        drifts.push({ path: key, global: redactLeaf(globalValue), workspace: redactLeaf(localValue) });
      }
    }
    driftCount += drifts.length;
    reports.push({
      workspace: ws,
      status: 'ok',
      file: local.file,
      leafCount: localLeaves.length,
      drifts,
      error: null,
    });
  }

  if (global.status === 'missing') {
    return {
      action: 'drift',
      global: { status: global.status, file: null, leafCount: 0, error: `全局配置不存在（候选: ${globalCandidates.join(', ')}）——可用 globalConfigPath 参数显式指定` },
      workspaces: reports,
      driftCount,
      notes: ['漂移检测为纯文件只读对比（不依赖 serve）；解析失败显性报错不静默兜底'],
    };
  }
  if (global.status === 'parse-error') {
    return {
      action: 'drift',
      global: { status: global.status, file: global.file, leafCount: 0, error: global.error },
      workspaces: reports,
      driftCount,
      notes: ['全局配置解析失败——diff 无基准，先修复全局配置（fail-loud，不静默兜底）'],
    };
  }

  return {
    action: 'drift',
    global: { status: 'ok', file: global.file, leafCount: global.value === null ? 0 : collectLeafPaths(global.value).length, error: null },
    workspaces: reports,
    driftCount,
    notes: [
      '漂移检测 = 全局 vs 工作区配置文件叶子路径 diff（12-20 拉齐工作常态化，01 §2.7）',
      '差异值已脱敏；GET /api/config 是合并生效值——本检测对比的是各配置文件原貌',
    ],
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function ocConfigExecute(
  deps: OcToolDeps,
  params: OcConfigParams,
  config: unknown,
): Promise<OcConfigReadResult | OcConfigWriteResult | OcConfigDriftResult | { error: string }> {
  const action = params.action ?? 'read';
  try {
    if (action === 'write') return await writeConfigTier(deps, config, params);
    if (action === 'drift') return await driftConfigTier(deps, config, params);
    return await readConfigTier(deps, config);
  } catch (err) {
    return { error: `oc_config ${action} 失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ocConfigExecutor(deps: OcToolDeps) {
  return (params: OcConfigParams, config: unknown) => ocConfigExecute(deps, params, config);
}
