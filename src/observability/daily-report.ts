/**
 * observability/daily-report.ts — 每日台账日报（01 §1.2；02 §6「日报提前至 P1 防功能空窗」）。
 *
 * 旧插件两轮重发事故的制度化方案（12-07 内存标记 → 12-12 跨代际齐鸣 → 12-13 claim-then-send）：
 * - claim 文件（dataDir/daily-report-claims.json）为唯一真源，磁盘持久化
 * - 每次 tick 前重读文件（不信任任何内存态——插件代际 retain 下内存去重不可靠）
 * - 先写 claim 再发送；发送失败回滚 claim（允许下一 tick 重试）
 * - 跨代际/跨进程幂等：多实例同时 tick，只有一个能写入 claim（先占坑者得发送权）
 *
 * 依赖规则：observability/ 只依赖 core/ 与本目录；不触网络（发送走 notifyCommand shell）。
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import type { Ledger } from '../core/ledger.js';
import type { TaskRecord } from '../core/types.js';
import { runNotify, type NotifyResult } from './notify.js';

export interface DailyReportConfig {
  /** 总开关（默认 true；旧插件并存期靠各自 enabled 隔离，本插件日报上线即接管） */
  enabled: boolean;
  /** 触发小时（0-23，默认 21） */
  hour: number;
  /** 触发分钟（默认 0） */
  minute: number;
}

export const DAILY_REPORT_DEFAULTS: DailyReportConfig = { enabled: true, hour: 21, minute: 0 };

/** claim 文件记录：已发送日期（YYYY-MM-DD 本地时区）列表（滚动保留 60 天防膨胀） */
export interface DailyReportClaims {
  sentDates: string[];
}

export const CLAIM_RETENTION_DAYS = 60;

/** 本地时区 YYYY-MM-DD（日报口径按本地日聚合） */
export function localDateKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function loadClaims(path: string): DailyReportClaims {
  try {
    if (!existsSync(path)) return { sentDates: [] };
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<DailyReportClaims>;
    if (!Array.isArray(raw.sentDates)) return { sentDates: [] };
    return { sentDates: raw.sentDates.filter((d): d is string => typeof d === 'string') };
  } catch {
    // 文件损坏：视为未占用（宁可重发一次，不可漏发）
    return { sentDates: [] };
  }
}

export function saveClaims(path: string, claims: DailyReportClaims): void {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - CLAIM_RETENTION_DAYS);
  const cutoffKey = localDateKey(cutoff);
  const kept = claims.sentDates.filter((d) => d >= cutoffKey);
  writeFileSync(path, JSON.stringify({ sentDates: kept }, null, 2), 'utf8');
}

/** 过去 24h 任务聚合（毫秒窗口，含此刻） */
export interface DailySummary {
  windowStart: number;
  windowEnd: number;
  total: number;
  byStatus: Record<string, number>;
  bySource: Record<string, number>;
  failures: Array<{ id: string; title: string; status: string; errorText: string | null }>;
  text: string;
}

const FAILURE_CAP = 5;

export function buildDailySummary(ledger: Ledger, now: number): DailySummary {
  const windowStart = now - 24 * 3_600_000;
  // 拉全量再窗口过滤（ledger 查询按状态；任务量级小，全量可接受）
  const all: TaskRecord[] = [];
  for (const status of ['running', 'pending-confirm', 'success', 'failed', 'timeout', 'lost'] as const) {
    for (const rec of ledger.listTasks({ status, limit: 1000 })) all.push(rec);
  }
  const inWindow = all.filter((r) => r.startedAt !== null && r.startedAt >= windowStart);
  const byStatus: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  for (const rec of inWindow) {
    byStatus[rec.status] = (byStatus[rec.status] ?? 0) + 1;
    const source = rec.source ?? 'unknown';
    bySource[source] = (bySource[source] ?? 0) + 1;
  }
  const failures = inWindow
    .filter((r) => r.status === 'failed' || r.status === 'timeout' || r.status === 'lost')
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    .slice(0, FAILURE_CAP)
    .map((r) => ({ id: r.id, title: r.title ?? '(无标题)', status: String(r.status), errorText: r.errorText }));

  const lines: string[] = [];
  lines.push(`[harness-bridge-opencode 日报] 过去 24 小时：${inWindow.length} 个任务`);
  lines.push(
    `状态：成功 ${byStatus['success'] ?? 0}｜失败 ${byStatus['failed'] ?? 0}｜超时 ${byStatus['timeout'] ?? 0}｜丢失 ${byStatus['lost'] ?? 0}｜进行中 ${byStatus['running'] ?? 0}｜待确认 ${byStatus['pending-confirm'] ?? 0}`,
  );
  const sourceParts = Object.entries(bySource).map(([k, v]) => `${k} ${v}`);
  if (sourceParts.length > 0) lines.push(`来源：${sourceParts.join('｜')}`);
  if (failures.length > 0) {
    lines.push('异常明细（最多 5 条）：');
    for (const f of failures) {
      const reason = f.errorText !== null && f.errorText !== '' ? `：${f.errorText.slice(0, 120)}` : '';
      lines.push(`- ${f.id}（${f.status}）${f.title.slice(0, 60)}${reason}`);
    }
  }
  if (inWindow.length === 0) lines.push('（过去 24 小时无任务记录）');

  return { windowStart, windowEnd: now, total: inWindow.length, byStatus, bySource, failures, text: lines.join('\n') };
}

export interface DailyReportDeps {
  ledger: Ledger;
  claimFile: string;
  /** 发送通道（默认 runNotify；测试注入假通道） */
  send?: (text: string) => Promise<NotifyResult>;
  notifyCommand?: string;
  now?: () => number;
}

export interface DailyReportOutcome {
  action: 'skipped-disabled' | 'skipped-already-sent' | 'sent' | 'send-failed-rolled-back' | 'no-command';
  dateKey: string;
  summary: DailySummary | null;
  note: string;
}

/**
 * claim-then-send 主流程（幂等）：
 * 1. 未到触发时刻由上层 tick 判断；本函数假定已到点
 * 2. 重读 claim 文件 → 今日已占用 → skipped
 * 3. 先写 claim → 发送 → 失败回滚 claim（下个 tick 重试）
 */
export async function claimThenSendDailyReport(deps: DailyReportDeps): Promise<DailyReportOutcome> {
  const now = deps.now ?? Date.now;
  const dateKey = localDateKey(new Date(now()));
  const summary = buildDailySummary(deps.ledger, now());
  const send =
    deps.send ??
    ((text: string) =>
      runNotify({
        command: deps.notifyCommand,
        payload: { status: 'daily-report', reportText: text },
      }));

  const claims = loadClaims(deps.claimFile);
  if (claims.sentDates.includes(dateKey)) {
    return { action: 'skipped-already-sent', dateKey, summary: null, note: `今日已发送（claim 命中 ${dateKey}）` };
  }
  // 先占坑（跨代际/跨进程幂等的关键：写盘成功者独占发送权）
  saveClaims(deps.claimFile, { sentDates: [...claims.sentDates, dateKey] });
  let result: NotifyResult;
  try {
    result = await send(summary.text);
  } catch (err) {
    saveClaims(deps.claimFile, { sentDates: claims.sentDates }); // 回滚
    return {
      action: 'send-failed-rolled-back',
      dateKey,
      summary,
      note: `发送异常已回滚 claim（下个 tick 重试）：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (result.noop) {
    saveClaims(deps.claimFile, { sentDates: claims.sentDates }); // 无通道：回滚避免无限占用
    return { action: 'no-command', dateKey, summary, note: 'notifyCommand 未配置——日报已生成但无发送通道' };
  }
  if (!result.delivered) {
    saveClaims(deps.claimFile, { sentDates: claims.sentDates }); // 失败回滚
    return { action: 'send-failed-rolled-back', dateKey, summary, note: `发送失败已回滚（下个 tick 重试）：${result.note}` };
  }
  return { action: 'sent', dateKey, summary, note: `日报已发送（${dateKey}，${summary.total} 任务）` };
}

/** tick 判定：配置启用 + 当前时刻在触发窗口（hour:minute 起的 5 分钟内，容忍 tick 抖动） */
export function shouldTriggerDailyReport(config: DailyReportConfig, now: Date): boolean {
  if (!config.enabled) return false;
  const minutes = now.getHours() * 60 + now.getMinutes();
  const target = config.hour * 60 + config.minute;
  return minutes >= target && minutes < target + 5;
}
