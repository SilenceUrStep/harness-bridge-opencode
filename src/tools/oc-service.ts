/**
 * tools/oc_service.ts — oc_service 服务进程管理工具（01 §2.6 D6；P1-1 任务书）。
 *
 * 五档能力（读直通 / 写确认 / 破坏性强制两段）：
 * - health（默认，读直通）：serve 探活（GET /api/info，复用 health.ts probeServe——
 *   HTTP 200 + 版本返回才判健康，03 §3.1）
 * - projects（读直通）：工作区注册清单（GET /api/project）
 * - patch-project（写，需确认）：PATCH /api/project/{id} 工作区注册信息更新
 * - start / stop / restart：走 CLI（serve 不可用时的原生通道——服务操作本就不该
 *   依赖 serve 自身存活）。stop/restart 为破坏性四类：强制两段式，affects 实拉
 *   台账 running 任务数（restart/stop 将断开所有在跑会话）；start 为普通写。
 *   restart/stop 执行后 best-effort 探活复核（未就绪如实标注，不作失败结论）
 *
 * 依赖规则：tools/ → opencode/health + opencode/endpoints + opencode/cli（服务操作）+ mgmt-gate。
 */

import { Type, type Static } from '@sinclair/typebox';
import { listProjects, patchProject } from '../opencode/endpoints/service.js';
import { probeServe } from '../opencode/health.js';
import { mgmtConfirmParams, runMgmtWrite } from './mgmt-gate.js';
import type { OcToolDeps, OcToolsRuntime } from './types.js';

export const OC_SERVICE_TOOL_NAME = 'oc_service';

export const ocServiceParameters = Type.Object({
  action: Type.Optional(
    Type.Union(
      [Type.Literal('health'), Type.Literal('projects'), Type.Literal('patch-project'), Type.Literal('start'), Type.Literal('stop'), Type.Literal('restart')],
      {
        description:
          'health = serve 探活（默认值，读直通）；projects = 工作区注册清单（读直通）；' +
          'patch-project = 工作区注册更新（写，需确认）；start/stop/restart = 服务操作（走 CLI；' +
          'stop/restart 破坏性强制两段式——断开所有在跑会话）',
      },
    ),
  ),
  projectId: Type.Optional(Type.String({ description: 'patch-project：目标工作区 id（来自 action:projects）' })),
  patch: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), { description: 'patch-project：工作区注册信息补丁（非空）' }),
  ),
  ...mgmtConfirmParams,
});

export type OcServiceParams = Static<typeof ocServiceParameters>;

function tail(text: string, max = 300): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

// ---------------------------------------------------------------------------
// 读档：探活 / 工作区清单（直通）
// ---------------------------------------------------------------------------

export interface OcServiceHealthResult {
  action: 'health';
  healthy: boolean;
  reason: string;
  version: string | null;
  latencyMs: number | null;
  checkedAt: number;
  serveUnavailable: boolean;
  note: string;
}

export async function healthTier(deps: OcToolDeps, config: unknown): Promise<OcServiceHealthResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const probe = await probeServe(client);
  return {
    action: 'health',
    healthy: probe.healthy,
    reason: probe.reason,
    version: probe.version,
    latencyMs: probe.latencyMs,
    checkedAt: probe.checkedAt,
    serveUnavailable: probe.serveUnavailable,
    note: probe.serveUnavailable
      ? 'serve 不可用（网络/超时）——服务 start/stop/restart 走 CLI 通道不受影响（本工具 action 可用）'
      : '探活必须 HTTP 实测：HTTP 200 + 版本返回才判健康（03 §3.1，进程在≠服务好）',
  };
}

export interface OcServiceProjectsResult {
  action: 'projects';
  count: number;
  projects: Array<{ id: string; raw: Record<string, unknown> }>;
  note: string;
}

export async function projectsTier(deps: OcToolDeps, config: unknown): Promise<OcServiceProjectsResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const projects = await listProjects(client);
  return {
    action: 'projects',
    count: projects.length,
    projects: projects.map((project) => ({ id: project.id, raw: project })),
    note: '工作区注册清单（GET /api/project）；LaunchAgent 只查询不代管（系统级操作边界外，01 §2.6）',
  };
}

// ---------------------------------------------------------------------------
// 写档：patch-project（需确认）/ start / stop / restart（CLI；stop/restart 破坏性）
// ---------------------------------------------------------------------------

export interface OcServiceWriteResult {
  action: 'patch-project' | 'start' | 'stop' | 'restart';
  confirmed?: true;
  cardId?: string;
  pendingConfirm?: { action: string; affects: string[]; confirmToken: string };
  notes?: string[];
  [key: string]: unknown;
}

async function patchProjectTier(
  deps: OcToolDeps,
  config: unknown,
  params: OcServiceParams,
): Promise<OcServiceWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const projectId = typeof params.projectId === 'string' ? params.projectId.trim() : '';
  if (projectId === '') return { error: 'patch-project 需要 projectId 参数（来自 action:projects）' };
  if (params.patch === undefined || params.patch === null || Object.keys(params.patch as Record<string, unknown>).length === 0) {
    return { error: 'patch-project 需要非空 patch 参数（无变更不写）' };
  }
  const patch = params.patch as Record<string, unknown>;
  const client = rt.mgmt.clientFactory();

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'service',
      action: `更新工作区注册 ${projectId}（PATCH /api/project/{id}：${Object.keys(patch).join(', ')}）`,
      affects: [`工作区注册记录 ${projectId} 的字段：${Object.keys(patch).join(', ')}`],
      destructive: false,
      digest: { projectId, patch },
      execute: async () => {
        await patchProject(client, projectId, patch);
        return { patched: projectId, appliedKeys: Object.keys(patch), note: '工作区注册更新完成，可用 action:projects 复核' };
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'patch-project');
}

/** CLI 服务操作执行体：exit 0 = 成功；超时/非零显性失败（输出不完整不可作成功结论） */
async function runServiceCli(rt: OcToolsRuntime, op: 'start' | 'stop' | 'restart'): Promise<Record<string, unknown>> {
  const run = await rt.mgmt.runCli(['service', op]);
  if (run.timedOut) {
    return { error: `opencode service ${op} 超时被终止（输出不完整，不可作成功结论）：${tail(run.stderr)}` };
  }
  if (run.code !== 0) {
    return { error: `opencode service ${op} 非零退出（code=${run.code}）：${tail(run.stderr) || tail(run.stdout)}` };
  }
  return { serviceOp: op, stdoutPreview: tail(run.stdout) || null, stderrPreview: run.stderr.trim() === '' ? null : tail(run.stderr) };
}

/** restart/stop 破坏性影响面实拉：台账 running 任务数（restart/stop 断所有在跑会话） */
function runningTaskAffect(rt: OcToolsRuntime, op: 'stop' | 'restart'): string[] {
  const running = rt.ledger.listTasks({ status: 'running' });
  const lines = [`serve 进程将被 ${op}——所有在跑会话断开；台账 running 任务 ${running.length} 个`];
  for (const rec of running.slice(0, 10)) {
    lines.push(`  - ${rec.id}（${rec.title ?? '无标题'}）`);
  }
  if (running.length > 10) lines.push(`  - …另有 ${running.length - 10} 条`);
  return lines;
}

async function serviceOpTier(
  deps: OcToolDeps,
  config: unknown,
  params: OcServiceParams,
  op: 'start' | 'stop' | 'restart',
): Promise<OcServiceWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const destructive = op !== 'start';
  const affects = destructive
    ? runningTaskAffect(rt, op)
    : ['serve 进程将启动（当前若已运行则由 CLI 报告实际状态）'];

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'service',
      action:
        op === 'restart'
          ? '重启 opencode serve（CLI service restart——断开所有在跑会话）'
          : op === 'stop'
            ? '停止 opencode serve（CLI service stop——断开所有在跑会话）'
            : '启动 opencode serve（CLI service start）',
      affects,
      destructive,
      digest: { op },
      execute: async () => {
        const result = await runServiceCli(rt, op);
        if (typeof result['error'] === 'string') return result;
        // restart/stop 后 best-effort 探活复核（serve 可能尚未就绪——如实标注，不作失败结论）
        if (op !== 'start') {
          try {
            const client = rt.mgmt.clientFactory();
            const probe = await probeServe(client);
            return {
              ...result,
              postProbe: { healthy: probe.healthy, reason: probe.reason, version: probe.version },
              note: probe.healthy
                ? `service ${op} 完成；探活复核通过（${probe.version ?? '?'}）`
                : `service ${op} 完成；探活复核未就绪（${probe.reason}）——稍后可用 action:health 复查，不作失败结论`,
            };
          } catch (err) {
            return {
              ...result,
              note: `service ${op} 完成；探活复核异常（${err instanceof Error ? err.message : String(err)}）——稍后可用 action:health 复查`,
            };
          }
        }
        return { ...result, note: `service ${op} 完成（CLI exit 0）；探活用 action:health 复查` };
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, op);
}

function mapGate(
  gate: Awaited<ReturnType<typeof runMgmtWrite>>,
  action: 'patch-project' | 'start' | 'stop' | 'restart',
): OcServiceWriteResult | { error: string } {
  if ('error' in gate) return { error: gate.error };
  if (!gate.confirmed) {
    return {
      action,
      cardId: gate.cardId,
      pendingConfirm: gate.pendingConfirm,
      notes: [
        action === 'stop' || action === 'restart'
          ? '破坏性操作强制两段式（断开所有在跑会话）：带 confirm:"auto" + 同 confirmToken 二次调用才执行'
          : '写操作已挂起（pending-confirm）：带 confirm:"auto" + 同 confirmToken 二次调用才执行',
        '服务操作走 CLI 兜底通道（不依赖 serve 自身存活）',
      ],
    };
  }
  return { action, confirmed: true as const, cardId: gate.cardId, ...gate.result };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function ocServiceExecute(
  deps: OcToolDeps,
  params: OcServiceParams,
  config: unknown,
): Promise<OcServiceHealthResult | OcServiceProjectsResult | OcServiceWriteResult | { error: string }> {
  const action = params.action ?? 'health';
  try {
    if (action === 'projects') return await projectsTier(deps, config);
    if (action === 'patch-project') return await patchProjectTier(deps, config, params);
    if (action === 'start' || action === 'stop' || action === 'restart') {
      return await serviceOpTier(deps, config, params, action);
    }
    return await healthTier(deps, config);
  } catch (err) {
    return { error: `oc_service ${action} 失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ocServiceExecutor(deps: OcToolDeps) {
  return (params: OcServiceParams, config: unknown) => ocServiceExecute(deps, params, config);
}
