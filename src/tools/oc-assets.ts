/**
 * tools/oc-assets.ts — oc_assets 资产管理工具（01 §2.4 D4；P1-1 任务书）。
 *
 * 三档能力（读直通 / 写确认）：
 * - inventory（默认，读直通）：agent/command/skill 三类只读 API 盘点（GET /api/agent,
 *   /api/command, /api/skill）+ rules 目录文件扫描（workspace 参数给出时）——
 *   资产 API 全只读，rules 无 API（D4 批次完整文件盘点）
 * - visibility-check（读直通）：命令可见性自检——按指定 cwd 列 .opencode/command/
 *   磁盘文件 vs GET /api/command 清单比对（「cwd 不对命令不加载」坑的自检，坑防御 #2）
 * - distribute（写，需确认）：资产分发 = 文件写入 <workspace>/.opencode/。
 *   默认 dry-run（只出计划不落盘）；apply:true 才写——写前备份（已存在文件拷贝到
 *   <backupDir>/assets/<ts>/）、写后只读 API 比对（agent/command/skill 出现在清单与否如实上报）
 *
 * 路径安全：分发路径必须是 <root>/<rest>（root ∈ agent|command|skill|rules），
 * 拒绝绝对路径/.. 穿越/空段（fail-loud）。
 */

import { Type, type Static } from '@sinclair/typebox';
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { listAgents, listCommands, listSkills } from '../opencode/endpoints/asset.js';
import { mgmtConfirmParams, runMgmtWrite } from './mgmt-gate.js';
import type { OcToolDeps } from './types.js';

export const OC_ASSETS_TOOL_NAME = 'oc_assets';

export const ASSET_ROOTS = ['agent', 'command', 'skill', 'rules'] as const;
export type AssetRoot = (typeof ASSET_ROOTS)[number];

export const ocAssetsParameters = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal('inventory'), Type.Literal('visibility-check'), Type.Literal('distribute')], {
      description:
        'inventory = 四类资产盘点（默认值，读直通）；visibility-check = 命令可见性自检（读直通，需 workspace）；' +
        'distribute = 资产分发（写，需确认；默认 dry-run，apply:true 才落盘，写前备份+写后 API 比对）',
    }),
  ),
  workspace: Type.Optional(
    Type.String({ description: '目标工作区目录（visibility-check/distribute 必填；inventory 的 rules 扫描可选）' }),
  ),
  files: Type.Optional(
    Type.Array(
      Type.Object({
        path: Type.String({ description: '相对 .opencode/ 的资产路径（如 command/review.md、agent/coder.md、skill/foo/SKILL.md）' }),
        content: Type.String({ description: '文件全文（markdown/frontmatter）' }),
      }),
      { description: 'distribute：要分发的文件清单' },
    ),
  ),
  apply: Type.Optional(
    Type.Boolean({ description: 'distribute：true = 进入确认闸门执行写盘；false/缺省 = dry-run 只出计划' }),
  ),
  ...mgmtConfirmParams,
});

export type OcAssetsParams = Static<typeof ocAssetsParameters>;

// ---------------------------------------------------------------------------
// 路径安全（纯函数，独立单测）
// ---------------------------------------------------------------------------

/** 分发路径校验：<root>/<rest>，root ∈ ASSET_ROOTS；拒绝绝对路径/.. 穿越/空段 */
export function validateAssetPath(path: string): { ok: true; root: AssetRoot; rest: string } | { ok: false; reason: string } {
  const normalized = path.replace(/\\/g, '/').trim();
  if (normalized === '') return { ok: false, reason: '资产路径为空' };
  if (normalized.startsWith('/')) return { ok: false, reason: `资产路径必须是相对 .opencode/ 的相对路径，收到绝对路径: ${path}` };
  const segments = normalized.split('/');
  const root = segments[0] as AssetRoot | undefined;
  if (root === undefined || !(ASSET_ROOTS as readonly string[]).includes(root)) {
    return { ok: false, reason: `资产路径必须以 ${ASSET_ROOTS.join('|')} 之一开头，收到: ${path}` };
  }
  const rest = segments.slice(1);
  if (rest.length === 0 || rest.every((segment) => segment === '')) {
    return { ok: false, reason: `资产路径缺少 root 下的文件名: ${path}` };
  }
  for (const segment of rest) {
    if (segment === '' ) return { ok: false, reason: `资产路径含空段: ${path}` };
    if (segment === '.' || segment === '..') return { ok: false, reason: `资产路径含目录穿越段（${segment}）: ${path}` };
  }
  return { ok: true, root, rest: rest.join('/') };
}

/** 资产名提取（API 比对用）：agent/command 取文件名去 .md；skill 取第一段目录名 */
export function assetApiName(root: AssetRoot, rest: string): string {
  if (root === 'skill') return rest.split('/')[0] ?? rest;
  const file = basename(rest);
  return file.replace(/\.md$/i, '');
}

// ---------------------------------------------------------------------------
// 读档：盘点 / 可见性自检（直通）
// ---------------------------------------------------------------------------

export interface OcAssetsInventoryResult {
  action: 'inventory';
  agents: Array<{ name: string; raw: Record<string, unknown> }>;
  commands: Array<{ name: string; raw: Record<string, unknown> }>;
  skills: Array<{ name: string; raw: Record<string, unknown> }>;
  rules: { workspace: string | null; files: string[]; note: string };
  notes: string[];
}

export async function inventoryAssets(
  deps: OcToolDeps,
  config: unknown,
  workspace?: string,
): Promise<OcAssetsInventoryResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const notes: string[] = [];

  const [agents, commands, skills] = await Promise.all([listAgents(client), listCommands(client), listSkills(client)]);

  // rules 无只读 API（能力清单域 5）——workspace 给出时走文件系统扫描（轻量盘点）
  const ws = typeof workspace === 'string' && workspace.trim() !== '' ? workspace.trim() : null;
  let ruleFiles: string[] = [];
  if (ws !== null) {
    const rulesDir = join(ws, '.opencode', 'rules');
    try {
      if (existsSync(rulesDir)) {
        ruleFiles = (await readdir(rulesDir)).filter((name) => name !== '' && !name.startsWith('.')).sort();
      }
    } catch (err) {
      notes.push(`rules 目录扫描失败（${rulesDir}）：${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    notes.push('rules 盘点需 workspace 参数（文件系统扫描 .opencode/rules/；D4 批次完整文件盘点）');
  }

  return {
    action: 'inventory',
    agents,
    commands,
    skills,
    rules: {
      workspace: ws,
      files: ruleFiles,
      note: ws === null ? '未扫描（缺 workspace 参数）' : `已扫描 ${ws}/.opencode/rules/`,
    },
    notes,
  };
}

export interface OcAssetsVisibilityResult {
  action: 'visibility-check';
  workspace: string;
  diskFiles: string[];
  apiCommands: string[];
  /** 磁盘存在且出现在 API 清单 = 可发现 */
  visible: string[];
  /** 磁盘存在但 API 清单没有 = cwd 不对/未加载（排查信号） */
  missingFromApi: string[];
  note: string;
}

export async function checkCommandVisibility(
  deps: OcToolDeps,
  config: unknown,
  workspace?: string,
): Promise<OcAssetsVisibilityResult | { error: string }> {
  const ws = typeof workspace === 'string' ? workspace.trim() : '';
  if (ws === '') return { error: 'visibility-check 需要 workspace 参数（按 cwd 检查命令可发现性——cwd 决定加载，坑防御 #2）' };
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();

  const commandDir = join(ws, '.opencode', 'command');
  let diskFiles: string[] = [];
  try {
    if (existsSync(commandDir)) {
      diskFiles = (await readdir(commandDir)).filter((name) => name.endsWith('.md')).sort();
    }
  } catch (err) {
    return { error: `命令目录读取失败（${commandDir}）：${err instanceof Error ? err.message : String(err)}` };
  }

  const commands = await listCommands(client);
  const apiNames = commands.map((command) => command.name);
  const diskNames = diskFiles.map((file) => file.replace(/\.md$/i, ''));
  const visible = diskNames.filter((name) => apiNames.includes(name));
  const missingFromApi = diskNames.filter((name) => !apiNames.includes(name));

  return {
    action: 'visibility-check',
    workspace: ws,
    diskFiles,
    apiCommands: apiNames,
    visible,
    missingFromApi,
    note:
      missingFromApi.length === 0
        ? '磁盘命令全部可发现（API 清单命中）'
        : '存在磁盘有而 API 清单没有的命令——检查 cwd 是否为目标工作区、文件命名/格式是否符合 opencode command 规范（cwd 不对命令不加载，坑防御 #2）',
  };
}

// ---------------------------------------------------------------------------
// 写档：资产分发（dry-run 默认 → apply 才写 + 写前备份 + 写后 API 比对）
// ---------------------------------------------------------------------------

export interface AssetFileSpec {
  path: string;
  content: string;
}

export interface AssetPlanItem {
  path: string;
  target: string;
  op: 'create' | 'overwrite';
  bytes: number;
}

export interface OcAssetsDistributeResult {
  action: 'distribute';
  dryRun?: true;
  confirmed?: true;
  cardId?: string;
  workspace?: string;
  plan?: AssetPlanItem[];
  applied?: Array<{ path: string; target: string; backupPath: string | null; apiVisible: boolean | null }>;
  pendingConfirm?: { action: string; affects: string[]; confirmToken: string };
  notes?: string[];
}

function resolveTargets(workspace: string, files: AssetFileSpec[]): AssetPlanItem[] | { error: string } {
  const wsAbs = resolve(workspace);
  const plan: AssetPlanItem[] = [];
  for (const file of files) {
    const verdict = validateAssetPath(file.path);
    if (!verdict.ok) return { error: verdict.reason };
    const target = join(wsAbs, '.opencode', verdict.root, verdict.rest);
    // 双保险：resolve 后目标必须仍位于 <ws>/.opencode/<root> 之下（防符号链接外的穿越）
    const guard = resolve(join(wsAbs, '.opencode', verdict.root));
    if (!resolve(target).startsWith(guard)) {
      return { error: `资产路径越界（resolve 后脱离 ${guard}）: ${file.path}` };
    }
    plan.push({
      path: file.path,
      target,
      op: existsSync(target) ? 'overwrite' : 'create',
      bytes: Buffer.byteLength(file.content, 'utf8'),
    });
  }
  return plan;
}

async function distributeAssets(
  deps: OcToolDeps,
  config: unknown,
  params: OcAssetsParams,
): Promise<OcAssetsDistributeResult | { error: string }> {
  const rt = deps.runtime(config);
  const ws = typeof params.workspace === 'string' ? params.workspace.trim() : '';
  if (ws === '') return { error: 'distribute 需要 workspace 参数（目标工作区目录）' };
  const files = Array.isArray(params.files) ? (params.files as AssetFileSpec[]) : [];
  if (files.length === 0) return { error: 'distribute 需要 files 参数（至少 1 个 {path, content}）' };

  const plan = resolveTargets(ws, files);
  if ('error' in plan) return plan;

  // dry-run（默认）：只出计划，零写入、零台账（读语义）
  if (params.apply !== true) {
    return {
      action: 'distribute',
      dryRun: true,
      workspace: ws,
      plan,
      notes: [
        'dry-run 计划（未写盘）：apply:true + confirm 闸门通过后才落盘',
        '写盘语义：写前备份（已存在文件 → <backupDir>/assets/<ts>/）→ 写入 → 只读 API 比对',
      ],
    };
  }

  // apply：写操作，过 confirm 闸门（affects = 文件清单，覆盖/新建逐个列出）
  const overwriteCount = plan.filter((item) => item.op === 'overwrite').length;
  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'assets',
      action: `分发 ${files.length} 个资产文件到 ${ws}/.opencode/（新建 ${files.length - overwriteCount} / 覆盖 ${overwriteCount}）`,
      affects: plan.map((item) => `${item.path}（${item.op === 'overwrite' ? '覆盖，写前备份' : '新建'}，${item.bytes}B）`),
      destructive: false,
      digest: { workspace: ws, files: files.map((file) => ({ path: file.path, content: file.content })) },
      execute: async () => {
        const stamp = new Date(rt.now()).toISOString().replace(/[:.]/g, '-');
        const applied: Array<{ path: string; target: string; backupPath: string | null; apiVisible: boolean | null }> = [];
        const backups: string[] = [];
        for (const item of plan) {
          await mkdir(dirname(item.target), { recursive: true });
          let backupPath: string | null = null;
          if (item.op === 'overwrite') {
            backupPath = join(rt.mgmt.backupDir, 'assets', stamp, item.path);
            await mkdir(dirname(backupPath), { recursive: true });
            await copyFile(item.target, backupPath);
            backups.push(backupPath);
          }
          const file = files.find((candidate) => candidate.path === item.path);
          if (file === undefined) throw new Error(`计划内文件缺少 content（${item.path}）——内部不一致`);
          await writeFile(item.target, file.content, 'utf8');
          applied.push({ path: item.path, target: item.target, backupPath, apiVisible: null });
        }

        // 写后只读 API 比对（agent/command/skill 有 API；rules 无 API 不比对）
        const client = rt.mgmt.clientFactory();
        const apiNotes: string[] = [];
        const apiLists = new Map<string, string[]>();
        for (const [root, loader] of [
          ['agent', listAgents],
          ['command', listCommands],
          ['skill', listSkills],
        ] as const) {
          const wanted = plan.filter((item) => item.path.split('/')[0] === root);
          if (wanted.length === 0) continue;
          try {
            apiLists.set(root, (await loader(client)).map((item) => item.name));
          } catch (err) {
            apiNotes.push(`${root} 只读清单比对失败（不影响写盘结果）：${err instanceof Error ? err.message : String(err)}`);
          }
        }
        for (const item of applied) {
          const root = item.path.split('/')[0] ?? '';
          const names = root === '' ? undefined : apiLists.get(root);
          if (root === '' || names === undefined) {
            item.apiVisible = null; // rules 无 API / API 读取失败（见 apiNotes）
            continue;
          }
          item.apiVisible = names.includes(assetApiName(root as AssetRoot, item.path.split('/').slice(1).join('/')));
        }

        const notVisible = applied.filter((item) => item.apiVisible === false).map((item) => item.path);
        return {
          applied,
          backups,
          note:
            notVisible.length === 0
              ? '写盘完成；写后只读 API 比对全部命中（或无需比对）'
              : `写盘完成；以下资产未出现在只读 API 清单（可能需 reload 或 cwd 不符）：${notVisible.join(', ')}`,
          ...(apiNotes.length > 0 ? { apiNotes } : {}),
        };
      },
    },
    params.confirm,
    params.confirmToken,
  );

  if ('error' in gate) return { error: gate.error };
  if (!gate.confirmed) {
    return {
      action: 'distribute',
      cardId: gate.cardId,
      pendingConfirm: gate.pendingConfirm,
      workspace: ws,
      notes: [
        '写操作已挂起（pending-confirm）：带 confirm:"auto" + 同 confirmToken 二次调用才落盘',
        '执行语义：写前备份（覆盖文件）→ 写入 → 写后只读 API 比对',
      ],
    };
  }
  return { action: 'distribute', confirmed: true as const, cardId: gate.cardId, ...(gate.result as Record<string, unknown>) } as OcAssetsDistributeResult;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function ocAssetsExecute(
  deps: OcToolDeps,
  params: OcAssetsParams,
  config: unknown,
): Promise<OcAssetsInventoryResult | OcAssetsVisibilityResult | OcAssetsDistributeResult | { error: string }> {
  const action = params.action ?? 'inventory';
  try {
    if (action === 'visibility-check') return await checkCommandVisibility(deps, config, params.workspace);
    if (action === 'distribute') return await distributeAssets(deps, config, params);
    return await inventoryAssets(deps, config, params.workspace);
  } catch (err) {
    return { error: `oc_assets ${action} 失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ocAssetsExecutor(deps: OcToolDeps) {
  return (params: OcAssetsParams, config: unknown) => ocAssetsExecute(deps, params, config);
}
