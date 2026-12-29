/**
 * tools/oc-session.ts — oc_session 会话管理工具（01 §2.5 D5；P1-1 任务书）。
 *
 * 四档能力（读直通 / 写确认 / 破坏性强制两段）：
 * - list（默认，读直通）：会话列表（GET /api/session，按 project 分；limit 截断）
 * - detail（读直通）：会话详情（GET /api/session/{id}）
 * - interrupt（写，需确认）：POST /api/session/{id}/interrupt——派单卡死的处置手段
 * - archive（破坏性，强制两段式）：批量归档清理 = 按年龄（olderThanDays，默认 30）
 *   生成将删会话清单（affects 实拉清单，含 id/标题/最后活动时间）→ 确认 →
 *   逐个 DELETE /api/session/{id}；删除不可逆。会话大小 API 未提供——仅按年龄
 *   筛选并如实标注；updatedAt 不可解析的会话不进清单（防误删）
 *
 * 依赖规则：tools/ → opencode/endpoints + mgmt-gate；serve 不可用显性报错（无 CLI 降级语义）。
 */

import { Type, type Static } from '@sinclair/typebox';
import {
  deleteSession,
  getSession,
  interruptSession as interruptSessionApi,
  listSessions,
  type SessionRecord,
} from '../opencode/endpoints/session.js';
import { mgmtConfirmParams, runMgmtWrite } from './mgmt-gate.js';
import type { OcToolDeps } from './types.js';

export const OC_SESSION_TOOL_NAME = 'oc_session';

export const ARCHIVE_DEFAULT_OLDER_THAN_DAYS = 30;
/** 单批删除清单上限（防一次性删除面失控；超出截断并标注） */
export const ARCHIVE_MAX_CANDIDATES = 200;

export const ocSessionParameters = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal('list'), Type.Literal('detail'), Type.Literal('interrupt'), Type.Literal('archive')], {
      description:
        'list = 会话列表（默认值，读直通）；detail = 会话详情（读直通，需 sessionId）；' +
        'interrupt = 中断会话（写，需确认）；archive = 批量归档清理（破坏性，强制两段式：先出清单→确认→删除）',
    }),
  ),
  sessionId: Type.Optional(Type.String({ description: 'detail/interrupt：目标会话 id' })),
  olderThanDays: Type.Optional(
    Type.Number({ description: `archive：清理 N 天前最后活动的会话（默认 ${ARCHIVE_DEFAULT_OLDER_THAN_DAYS}）` }),
  ),
  project: Type.Optional(Type.String({ description: 'archive/list：按 project 过滤（会话记录 projectID/projectId 字段）' })),
  limit: Type.Optional(Type.Number({ description: 'list：返回条数上限（默认 50）' })),
  ...mgmtConfirmParams,
});

export type OcSessionParams = Static<typeof ocSessionParameters>;

// ---------------------------------------------------------------------------
// 容错提取（会话字段形状未实锤：title/time 嵌套均试；解析不出如实标注）
// ---------------------------------------------------------------------------

export function extractSessionTitle(raw: Record<string, unknown>): string | null {
  const direct = raw['title'];
  if (typeof direct === 'string' && direct !== '') return direct;
  return null;
}

/** 容错提取最后活动毫秒（updatedAt/time.updatedAt/createdAt/time.createdAt；ISO 或 epoch） */
export function extractSessionUpdatedAt(raw: Record<string, unknown>): number | null {
  const time = raw['time'] as Record<string, unknown> | undefined;
  for (const candidate of [raw['updatedAt'], time?.['updatedAt'], raw['createdAt'], time?.['createdAt']]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate;
    if (typeof candidate === 'string' && candidate !== '') {
      const parsed = Date.parse(candidate);
      if (!Number.isNaN(parsed)) return parsed;
    }
  }
  return null;
}

function projectOf(raw: Record<string, unknown>): string | null {
  for (const key of ['projectID', 'projectId', 'project']) {
    const value = raw[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 读档：列表 / 详情（直通）
// ---------------------------------------------------------------------------

export interface OcSessionListResult {
  action: 'list';
  count: number;
  total: number;
  sessions: Array<{
    id: string;
    title: string | null;
    updatedAt: number | null;
    project: string | null;
    raw: Record<string, unknown>;
  }>;
  lines: string[];
  note: string;
}

export async function listSessionTier(
  deps: OcToolDeps,
  config: unknown,
  params: { project?: string; limit?: number },
): Promise<OcSessionListResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const all = await listSessions(client);
  const filtered =
    typeof params.project === 'string' && params.project.trim() !== ''
      ? all.filter((session) => projectOf(session) === params.project!.trim())
      : all;
  const limit =
    typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit >= 1
      ? Math.min(Math.floor(params.limit), 500)
      : 50;
  const sessions = filtered.slice(0, limit);
  const lines = sessions.map((session) => {
    const title = extractSessionTitle(session) ?? '(无标题)';
    const updated = extractSessionUpdatedAt(session);
    return `${session.id} ｜ ${title} ｜ ${updated === null ? '时间未知' : new Date(updated).toISOString()}`;
  });
  return {
    action: 'list',
    count: sessions.length,
    total: filtered.length,
    sessions: sessions.map((session) => ({
      id: session.id,
      title: extractSessionTitle(session),
      updatedAt: extractSessionUpdatedAt(session),
      project: projectOf(session),
      raw: session,
    })),
    lines,
    note: `会话列表按 project 分（GET /api/session）；显示 ${sessions.length}/${filtered.length} 条`,
  };
}

export interface OcSessionDetailResult {
  action: 'detail';
  sessionId: string;
  session: SessionRecord;
}

export async function detailSessionTier(
  deps: OcToolDeps,
  config: unknown,
  sessionId?: string,
): Promise<OcSessionDetailResult | { error: string }> {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (id === '') return { error: 'detail 需要 sessionId 参数' };
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  return { action: 'detail', sessionId: id, session: await getSession(client, id) };
}

// ---------------------------------------------------------------------------
// 写档：interrupt（需确认）/ archive（破坏性，强制两段）
// ---------------------------------------------------------------------------

export interface OcSessionWriteResult {
  action: 'interrupt' | 'archive';
  confirmed?: true;
  cardId?: string;
  pendingConfirm?: { action: string; affects: string[]; confirmToken: string };
  notes?: string[];
  [key: string]: unknown;
}

async function interruptSessionTier(
  deps: OcToolDeps,
  config: unknown,
  params: OcSessionParams,
): Promise<OcSessionWriteResult | { error: string }> {
  const id = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
  if (id === '') return { error: 'interrupt 需要 sessionId 参数（目标会话 id，来自 action:list）' };
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'session',
      action: `中断会话 ${id}（POST /api/session/{id}/interrupt）`,
      affects: [`会话 ${id} 的在跑任务将被中断（派单卡死处置手段）`],
      destructive: false,
      digest: { sessionId: id },
      execute: async () => {
        await interruptSessionApi(client, id);
        return { interrupted: id, note: '中断指令已发送（会话停在当前步，不删除任何内容）' };
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'interrupt');
}

async function archiveSessionTier(
  deps: OcToolDeps,
  config: unknown,
  params: OcSessionParams,
): Promise<OcSessionWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const olderThanDays =
    typeof params.olderThanDays === 'number' && Number.isFinite(params.olderThanDays) && params.olderThanDays > 0
      ? params.olderThanDays
      : ARCHIVE_DEFAULT_OLDER_THAN_DAYS;
  const project = typeof params.project === 'string' && params.project.trim() !== '' ? params.project.trim() : null;
  const client = rt.mgmt.clientFactory();
  const now = rt.now();

  // 破坏性影响面实拉：按年龄生成将删会话清单（updatedAt 不可解析的不进清单，防误删）
  const all = await listSessions(client);
  const scoped = project === null ? all : all.filter((session) => projectOf(session) === project);
  const cutoff = now - olderThanDays * 86_400_000;
  const candidates = scoped.filter((session) => {
    const updated = extractSessionUpdatedAt(session);
    return updated !== null && updated < cutoff;
  });
  const skippedUnknownTime = scoped.length - candidates.length;

  const affectLines = candidates.slice(0, ARCHIVE_MAX_CANDIDATES).map((session) => {
    const title = extractSessionTitle(session) ?? '(无标题)';
    const updated = extractSessionUpdatedAt(session);
    return `${session.id}（${title}，最后活动 ${updated === null ? '未知' : new Date(updated).toISOString()}）`;
  });
  if (candidates.length > ARCHIVE_MAX_CANDIDATES) {
    affectLines.push(`…另有 ${candidates.length - ARCHIVE_MAX_CANDIDATES} 条超上限截断（分批执行）`);
  }

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'session',
      action: `批量归档清理会话（> ${olderThanDays} 天：${candidates.length} 条${project === null ? '' : `，project=${project}`}）`,
      affects:
        candidates.length === 0
          ? ['（无符合条件的会话——执行为空操作）']
          : affectLines,
      destructive: true,
      digest: { olderThanDays, project },
      execute: async () => {
        const deleted: Array<{ id: string }> = [];
        const failed: Array<{ id: string; error: string }> = [];
        for (const session of candidates.slice(0, ARCHIVE_MAX_CANDIDATES)) {
          try {
            await deleteSession(client, session.id);
            deleted.push({ id: session.id });
          } catch (err) {
            failed.push({ id: session.id, error: err instanceof Error ? err.message : String(err) });
          }
        }
        const payload: Record<string, unknown> = {
          deleted,
          failed,
          note:
            `清理完成：删除 ${deleted.length} 条，失败 ${failed.length} 条` +
            `${skippedUnknownTime > 0 ? `；${skippedUnknownTime} 条时间不可解析未进清单（防误删）` : ''}`,
        };
        if (failed.length > 0) {
          payload['error'] = `会话删除部分失败（${failed.length}/${deleted.length + failed.length}）：${failed[0]?.error ?? ''}`;
        }
        return payload;
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'archive');
}

function mapGate(
  gate: Awaited<ReturnType<typeof runMgmtWrite>>,
  action: 'interrupt' | 'archive',
): OcSessionWriteResult | { error: string } {
  if ('error' in gate) return { error: gate.error };
  if (!gate.confirmed) {
    return {
      action,
      cardId: gate.cardId,
      pendingConfirm: gate.pendingConfirm,
      notes: [
        action === 'archive'
          ? '破坏性操作强制两段式（删除不可逆）：带 confirm:"auto" + 同 confirmToken 二次调用才执行'
          : '写操作已挂起（pending-confirm）：带 confirm:"auto" + 同 confirmToken 二次调用才执行',
      ],
    };
  }
  return { action, confirmed: true as const, cardId: gate.cardId, ...gate.result };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function ocSessionExecute(
  deps: OcToolDeps,
  params: OcSessionParams,
  config: unknown,
): Promise<OcSessionListResult | OcSessionDetailResult | OcSessionWriteResult | { error: string }> {
  const action = params.action ?? 'list';
  try {
    if (action === 'detail') return await detailSessionTier(deps, config, params.sessionId);
    if (action === 'interrupt') return await interruptSessionTier(deps, config, params);
    if (action === 'archive') return await archiveSessionTier(deps, config, params);
    return await listSessionTier(deps, config, { project: params.project, limit: params.limit });
  } catch (err) {
    return { error: `oc_session ${action} 失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ocSessionExecutor(deps: OcToolDeps) {
  return (params: OcSessionParams, config: unknown) => ocSessionExecute(deps, params, config);
}
