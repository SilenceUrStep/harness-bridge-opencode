/**
 * runner/headless.ts — headless 兜底通道（02 §2；03 §2.3）。
 *
 * 触发条件（tools 层判定）：serve 不可用或 ACP 通道故障时降级
 * `opencode run -p "<task>" --format json`（--json 参数不存在，正确标志
 * 是 --format json——03 §2.3 实测 CLI help 实锤）。
 *
 * 事件流解析口径（03 §2.3 / 坑防御 #3）：
 * - JSON 事件流逐行解析（progress/result/error 事件）
 * - 退出码仅 0/1 不可信，只作辅助——成功/失败结论必须由事件流支撑
 *   （pitfalls.assertEventBackedConclusion 是结论合法性校验出口）
 * - 权限请求事件默认 reject 的坑：解析事件流识别（pitfalls.analyzeHeadlessPermissionReject）
 * - 超时后终止子进程（SIGTERM → 宽限 → SIGKILL）
 *
 * spawn 可注入（core/types.SpawnImpl）：单测离线，不拉起真实 opencode。
 */

import { spawn } from 'node:child_process';
import type { SpawnImpl } from '../core/types.js';

export const DEFAULT_HEADLESS_TIMEOUT_MS = 600_000;
export const DEFAULT_KILL_GRACE_MS = 2_000;
/** 正确标志是 --format json（--json 不存在，03 §2.3） */
export const HEADLESS_FORMAT_FLAG = '--format';
export const HEADLESS_FORMAT_VALUE = 'json';

export class HeadlessError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HeadlessError';
  }
}

// ---------------------------------------------------------------------------
// 事件流解析（纯函数，fixture 可测）
// ---------------------------------------------------------------------------

export type HeadlessEventKind = 'progress' | 'result' | 'error' | 'permission' | 'unknown';

export interface HeadlessEvent {
  kind: HeadlessEventKind;
  raw: Record<string, unknown>;
  /** 事件文本（text/message 字段，取第一个字符串） */
  text: string | null;
  message: string | null;
}

export interface HeadlessStreamParse {
  events: HeadlessEvent[];
  /** 非 JSON 行（CLI banner 等噪音）：显性收集，不静默丢 */
  malformed: string[];
}

/**
 * 事件分类（容错口径，实拉事件流字段可能演化）：
 * type 字段直判 progress/result/error/permission*；
 * 无 type 时看 error / permission 字段；都不中 → unknown（不猜）。
 */
export function classifyHeadlessEventKind(raw: Record<string, unknown>): HeadlessEventKind {
  const type = typeof raw['type'] === 'string' ? raw['type'].toLowerCase() : '';
  if (type === 'progress') return 'progress';
  if (type === 'result') return 'result';
  if (type === 'error') return 'error';
  if (type === 'permission' || type.startsWith('permission')) return 'permission';
  if ('error' in raw) return 'error';
  if ('permission' in raw) return 'permission';
  return 'unknown';
}

export class HeadlessEventParseError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HeadlessEventParseError';
  }
}

/** 单行解析（纯函数）：空白行 → null；非 JSON → 抛（流式解析方收集 malformed） */
export function parseHeadlessEventLine(line: string): HeadlessEvent | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new HeadlessEventParseError(`headless 事件行非 JSON：${trimmed.slice(0, 120)}`, { cause: err });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HeadlessEventParseError(`headless 事件行不是 JSON 对象：${trimmed.slice(0, 120)}`);
  }
  const raw = parsed as Record<string, unknown>;
  const text = firstString(raw['text'], raw['data'] as unknown, raw['part']);
  const message = firstString(raw['message'], raw['error']);
  return { kind: classifyHeadlessEventKind(raw), raw, text, message };
}

/** 事件流解析（纯函数）：逐行 JSON；噪音行进 malformed（显性计数，不静默丢） */
export function parseHeadlessEventStream(text: string): HeadlessStreamParse {
  const events: HeadlessEvent[] = [];
  const malformed: string[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const event = parseHeadlessEventLine(line);
      if (event !== null) events.push(event);
    } catch {
      malformed.push(line.slice(0, 200));
    }
  }
  return { events, malformed };
}

/** 派单命令行拼装（纯函数）：`opencode run -p "<task>" --format json` */
export function buildHeadlessArgs(taskText: string): string[] {
  const text = taskText.trim();
  if (text === '') throw new HeadlessError('任务书文本为空——拒绝派空任务（fail-loud）');
  return ['run', '-p', text, HEADLESS_FORMAT_FLAG, HEADLESS_FORMAT_VALUE];
}

// ---------------------------------------------------------------------------
// 执行（spawn 可注入）
// ---------------------------------------------------------------------------

export interface HeadlessRunOptions {
  cwd?: string;
  /** 附加环境变量（叠加 process.env；标签 env 由调用方从这里传入） */
  env?: Record<string, string>;
  /** 默认 600000（= 全局派单超时默认 10m，03 §5.1） */
  timeoutMs?: number;
  /** SIGTERM 后宽限毫秒，超宽限 SIGKILL */
  killGraceMs?: number;
  bin?: string;
  /** 注入 spawn（单测离线） */
  spawnImpl?: SpawnImpl;
}

export type HeadlessOutcome = 'result' | 'error' | 'timeout' | 'unknown';

export interface HeadlessRunResult {
  /** 终态结论：必须由事件流支撑（退出码仅辅助，坑防御 #3） */
  outcome: HeadlessOutcome;
  timedOut: boolean;
  /** 退出码（仅辅助诊断，不作结论） */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  events: HeadlessEvent[];
  /** 首个 result 事件文本（outcome=result 时通常非空） */
  resultText: string | null;
  /** 首个 error 事件文本（outcome=error 时通常非空） */
  errorText: string | null;
  progressCount: number;
  /** 权限事件计数（默认 reject 坑的识别挂点，pitfalls 坑防御 #3） */
  permissionCount: number;
  malformedLineCount: number;
  stdoutTail: string | null;
  stderrTail: string | null;
  durationMs: number;
}

const defaultSpawnImpl: SpawnImpl = (command, args, options) =>
  spawn(command, args, {
    cwd: options?.cwd,
    env: options?.env === undefined ? undefined : { ...process.env, ...options.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as unknown as import('node:child_process').ChildProcess;

const TAIL_LIMIT = 2000;

/**
 * headless 兜底执行：`opencode run -p <task> --format json`。
 * 结论推导（退出码仅辅助）：timedOut → timeout；有 result 事件 → result；
 * 有 error 事件 → error；两者皆无 → unknown（退出码 0 也不判成功，坑防御 #3）。
 */
export async function runHeadless(taskText: string, options: HeadlessRunOptions = {}): Promise<HeadlessRunResult> {
  const args = buildHeadlessArgs(taskText);
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new HeadlessError(`timeoutMs 必须为正数，收到 ${String(timeoutMs)}`);
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const bin = options.bin ?? 'opencode';
  const spawnImpl = options.spawnImpl ?? defaultSpawnImpl;

  const startedAt = Date.now();
  const env = options.env === undefined ? undefined : { ...process.env, ...options.env };
  const child = spawnImpl(bin, args, { cwd: options.cwd, env });

  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let killer: NodeJS.Timeout | null = null;

  child.stdout?.on('data', (chunk: unknown) => {
    stdout += typeof chunk === 'string' ? chunk : String(chunk);
  });
  child.stderr?.on('data', (chunk: unknown) => {
    stderr += typeof chunk === 'string' ? chunk : String(chunk);
  });

  const terminate = (): void => {
    child.kill('SIGTERM');
    killer = setTimeout(() => {
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    }, killGraceMs);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);

  let settled = false;
  let closeInfo: { code: number | null; signal: NodeJS.Signals | null };
  try {
    closeInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on('close', (code, signal) => {
        if (!settled) {
          settled = true;
          resolve({ code, signal });
        }
      });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  } catch (err) {
    throw new HeadlessError(`opencode CLI 启动失败（headless 兜底）：${err instanceof Error ? err.message : String(err)}`, err);
  } finally {
    clearTimeout(timer);
    if (killer !== null) clearTimeout(killer);
  }

  const parsed = parseHeadlessEventStream(stdout);
  const hasResult = parsed.events.some((event) => event.kind === 'result');
  const hasError = parsed.events.some((event) => event.kind === 'error');
  const firstResult = parsed.events.find((event) => event.kind === 'result');
  const firstError = parsed.events.find((event) => event.kind === 'error');

  const outcome: HeadlessOutcome = timedOut
    ? 'timeout'
    : hasResult
      ? 'result'
      : hasError
        ? 'error'
        : 'unknown';

  return {
    outcome,
    timedOut,
    exitCode: closeInfo.code,
    signal: closeInfo.signal,
    events: parsed.events,
    resultText: firstResult?.text ?? firstResult?.message ?? null,
    errorText: firstError?.message ?? firstError?.text ?? null,
    progressCount: parsed.events.filter((event) => event.kind === 'progress').length,
    permissionCount: parsed.events.filter((event) => event.kind === 'permission').length,
    malformedLineCount: parsed.malformed.length,
    stdoutTail: stdout === '' ? null : tail(stdout),
    stderrTail: stderr === '' ? null : tail(stderr),
    durationMs: Date.now() - startedAt,
  };
}

function firstString(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return null;
}

function tail(text: string): string {
  return text.length <= TAIL_LIMIT ? text : `…${text.slice(-TAIL_LIMIT)}`;
}
