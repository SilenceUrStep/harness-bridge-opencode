/**
 * observability/notify.ts — notifyCommand 通知封装（03 §2.4；P0-3 任务书 §3）。
 *
 * - shell 命令执行：/bin/sh -c（统一入口，error 监听兜底——旧仓 bash 无监听
 *   uncaughtException 崩网关的教训：通知失败绝不放大故障）
 * - env 注入任务上下文变量：HB_TASK_ID/HB_TAG/HB_STATUS/HB_EXIT_CODE/HB_DURATION/HB_LOG_FILE
 * - 未配置 notifyCommand → no-op 显性标注（不做无声吞掉）
 * - spawn 可注入（core/types.SpawnImpl）：单测离线，不真实发通知
 *
 * 依赖规则：observability/ 只依赖 core/ 与本目录。
 */

import { spawn as nodeSpawn } from 'node:child_process';
import type { SpawnImpl } from '../core/types.js';

/** 任务上下文环境变量（03 §2.4 env 注入清单） */
export const HB_ENV_KEYS = {
  taskId: 'HB_TASK_ID',
  tag: 'HB_TAG',
  status: 'HB_STATUS',
  exitCode: 'HB_EXIT_CODE',
  duration: 'HB_DURATION',
  logFile: 'HB_LOG_FILE',
  reportText: 'HB_REPORT_TEXT',
} as const;

export interface NotifyPayload {
  taskId?: string | null;
  tag?: string | null;
  status?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  logFile?: string | null;
  /** 日报文本（daily-report 专用通道；经 HB_REPORT_TEXT env 注入，命令从该变量读取正文） */
  reportText?: string | null;
}

export interface NotifyResult {
  /** true = 有命令且已执行（noop=false）；false = 未配置或未执行 */
  requested: boolean;
  delivered: boolean;
  /** true = notifyCommand 未配置（显性标注，非静默） */
  noop: boolean;
  note: string;
  exitCode: number | null;
  durationMs: number | null;
  stdoutTail: string;
  stderrTail: string;
}

/** 通知命令执行超时（通知链路不应拖长；超时 kill + 显性结果） */
export const NOTIFY_DEFAULT_TIMEOUT_MS = 30_000;
/** stdout/stderr 尾部保留字节数（防大输出撑爆台账/日志） */
const OUTPUT_TAIL_CHARS = 2_000;

export function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;
}

/** env 注入：基础环境 + HB_* 任务上下文（数字/空值规整为可读字符串） */
export function buildNotifyEnv(
  payload: NotifyPayload,
  baseEnv: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv };
  env[HB_ENV_KEYS.taskId] = payload.taskId ?? '';
  env[HB_ENV_KEYS.tag] = payload.tag ?? '';
  env[HB_ENV_KEYS.status] = payload.status ?? '';
  env[HB_ENV_KEYS.exitCode] = payload.exitCode === null || payload.exitCode === undefined ? '' : String(payload.exitCode);
  env[HB_ENV_KEYS.duration] = payload.durationMs === null || payload.durationMs === undefined ? '' : String(payload.durationMs);
  env[HB_ENV_KEYS.logFile] = payload.logFile ?? '';
  env[HB_ENV_KEYS.reportText] = payload.reportText ?? '';
  return env;
}

/** 默认 spawn：/bin/sh -c（shell 命令语义；core SpawnImpl 结构适配） */
export const shellSpawnImpl: SpawnImpl = (command, args, options) =>
  nodeSpawn(command, [...args], {
    cwd: options?.cwd,
    env: options?.env as NodeJS.ProcessEnv | undefined,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

export interface NotifyRunOptions {
  /** notifyCommand 配置（undefined/空串 = 未配置 → noop 显性标注） */
  command: string | undefined;
  payload: NotifyPayload;
  /** 基础环境（默认 process.env；测试注入） */
  env?: Record<string, string | undefined>;
  /** spawn 注入（默认 /bin/sh -c） */
  spawnImpl?: SpawnImpl;
  /** 执行超时毫秒（默认 30s；超时 kill 不算 delivered） */
  timeoutMs?: number;
  cwd?: string;
  now?: () => number;
}

function noopResult(note: string): NotifyResult {
  return { requested: false, delivered: false, noop: true, note, exitCode: null, durationMs: null, stdoutTail: '', stderrTail: '' };
}

function failureResult(note: string, extra: Partial<NotifyResult> = {}): NotifyResult {
  return { requested: true, delivered: false, noop: false, note, exitCode: null, durationMs: null, stdoutTail: '', stderrTail: '', ...extra };
}

/**
 * 执行一次通知命令（shell），收集退出码与输出尾部。
 * 任何失败（spawn 异常/超时/非零退出）→ delivered=false + 显性 note，绝不抛出。
 */
export async function runNotify(options: NotifyRunOptions): Promise<NotifyResult> {
  const command = typeof options.command === 'string' ? options.command.trim() : '';
  if (command === '') {
    return noopResult('notifyCommand 未配置——通知 no-op（显性标注，03 §5.1）');
  }
  const spawnImpl = options.spawnImpl ?? shellSpawnImpl;
  const timeoutMs = options.timeoutMs ?? NOTIFY_DEFAULT_TIMEOUT_MS;
  const env = buildNotifyEnv(options.payload, options.env);
  const startedAt = (options.now ?? Date.now)();

  let child;
  try {
    child = spawnImpl('/bin/sh', ['-c', command], { cwd: options.cwd, env });
  } catch (err) {
    return failureResult(`通知命令 spawn 失败：${err instanceof Error ? err.message : String(err)}`);
  }

  return await new Promise<NotifyResult>((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (result: NotifyResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // kill 失败不再放大
      }
      finish(failureResult(`通知命令超时（>${timeoutMs}ms），已 SIGTERM 终止`, { durationMs: (options.now ?? Date.now)() - startedAt }));
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      finish(failureResult(`通知命令执行失败：${err.message}`, { durationMs: (options.now ?? Date.now)() - startedAt }));
    });
    child.stdout?.on('data', (chunk: unknown) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: unknown) => {
      stderr += String(chunk);
    });
    child.on('close', (code) => {
      const durationMs = (options.now ?? Date.now)() - startedAt;
      const result: NotifyResult = {
        requested: true,
        delivered: code === 0,
        noop: false,
        note:
          code === 0
            ? `通知已送达（exit=0，耗时 ${durationMs}ms）`
            : `通知命令非零退出（exit=${String(code)}）——送达失败，待重试/落盘`,
        exitCode: code,
        durationMs,
        stdoutTail: tail(stdout),
        stderrTail: tail(stderr),
      };
      finish(result);
    });
  });
}
