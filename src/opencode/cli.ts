/**
 * opencode/cli.ts — opencode CLI 兜底通道（02 §2；03 §3.1 HTTP→CLI→显性报错 的第二级）。
 *
 * 设计要点：
 * - 统一入口 runCli(args)：spawn `opencode <sub>`，收集 stdout/stderr，超时终止（SIGTERM→宽限→SIGKILL）
 * - 内网链路慢：CLI 默认超时 120s，禁 30-40s 误杀（03 §3.1）
 * - JSON 输出解析：整段 JSON 优先，失败回落 NDJSON 逐行；两者都失败 → CliJsonParseError 显性报错
 * - 错误显性传递：非零退出/超时/spawn 失败全部抛 CliError，不静默吞
 * - spawn 可注入（SpawnImpl 来自 core/types），单测离线不拉起真实 opencode
 */

import { spawn } from 'node:child_process';
import type { ChildProcessLike, SpawnImpl } from '../core/types.js';

/** CLI 默认超时 120s（03 §3.1：内网链路慢，禁 30-40s 误杀） */
export const DEFAULT_CLI_TIMEOUT_MS = 120_000;

export class CliError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CliError';
  }
}

/** CLI JSON 输出解析失败（显性报错，不猜格式） */
export class CliJsonParseError extends CliError {
  readonly stdoutPreview: string;

  constructor(message: string, stdoutPreview: string) {
    super(message);
    this.name = 'CliJsonParseError';
    this.stdoutPreview = stdoutPreview;
  }
}

/** CLI 超时（已被终止）：视为失败而非成功（03 §3.1 内网禁误杀的另一面——超时也必须显性） */
export class CliTimeoutError extends CliError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message: string) {
    super(message);
    this.name = 'CliTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export interface CliRunOptions {
  cwd?: string;
  /** 附加环境变量（叠加在 process.env 之上） */
  env?: Record<string, string>;
  /** 默认 120000（03 §3.1：内网链路慢，禁 30-40s 误杀） */
  timeoutMs?: number;
  /** SIGTERM 后等待进程自行退出的宽限毫秒，超宽限 SIGKILL */
  killGraceMs?: number;
  /** CLI 可执行名（默认 opencode，可注入便于测试） */
  bin?: string;
  /** 注入 spawn（单测离线） */
  spawnImpl?: SpawnImpl;
}

export interface CliRunResult {
  /** 退出码（诊断信息） */
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/** 默认 spawn：真实 node:child_process（ChildProcess 结构满足 ChildProcessLike） */
const defaultSpawnImpl: SpawnImpl = (command, args, options) =>
  spawn(command, args, {
    cwd: options?.cwd,
    env: options?.env === undefined ? undefined : { ...process.env, ...options.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as unknown as ChildProcessLike;

/**
 * 统一 CLI 入口：spawn `opencode <sub>`。
 * 底层通道：只负责进程生命周期与输出收集，不解释退出码语义（由调用方/policy 层判断）。
 */
export async function runCli(args: readonly string[], options: CliRunOptions = {}): Promise<CliRunResult> {
  if (args.length === 0) throw new CliError('runCli 需要至少一个子命令参数');
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new CliError(`timeoutMs 必须为正数，收到 ${timeoutMs}`);
  const killGraceMs = options.killGraceMs ?? 2_000;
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
  try {
    const closed = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.on('close', (code, signal) => {
          if (!settled) resolve({ code, signal });
        });
        child.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      },
    );
    return {
      code: closed.code,
      signal: closed.signal,
      stdout,
      stderr,
      timedOut,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    throw new CliError(`opencode CLI 启动失败（${bin} ${args.join(' ')}）：${err instanceof Error ? err.message : String(err)}`, err);
  } finally {
    settled = true;
    clearTimeout(timer);
    if (killer !== null) clearTimeout(killer);
  }
}

/**
 * runCli + JSON 解析 policy：
 * - 超时 → CliTimeoutError（输出可能截断，不可当成功）
 * - 非零退出 → CliError（附 stderr 尾段，错误显性传递）
 * - 解析：整段 JSON 优先 → 回落 NDJSON 逐行（全部行都失败才报错）
 */
export async function runCliJson<T = unknown>(args: readonly string[], options: CliRunOptions = {}): Promise<T> {
  const result = await runCli(args, options);
  if (result.timedOut) {
    throw new CliTimeoutError(options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS, `opencode CLI 超时被终止（${args.join(' ')}）：输出不完整，不可作结论`);
  }
  if (result.code !== 0) {
    const stderrTail = result.stderr.length > 0 ? `｜stderr: ${tail(result.stderr, 400)}` : '';
    throw new CliError(`opencode CLI 非零退出（code=${result.code}）：${args.join(' ')}${stderrTail}`);
  }
  return parseCliJson(result.stdout) as T;
}

/**
 * CLI JSON 输出解析（纯函数）：
 * 整段 JSON.parse 成功 → 原样返回；否则尝试 NDJSON 逐行解析（忽略空行），
 * 至少一行成功 → 返回解析值数组；全部失败 → CliJsonParseError（显性）。
 */
export function parseCliJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (trimmed === '') {
    throw new CliJsonParseError('opencode CLI 输出为空，无法解析 JSON', '');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // 回落 NDJSON：CLI 部分子命令输出逐行 JSON 事件流
    const lines = trimmed.split('\n').filter((line) => line.trim() !== '');
    const parsed: unknown[] = [];
    let failedLines = 0;
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        failedLines += 1;
      }
    }
    if (parsed.length > 0 && failedLines < lines.length) {
      return parsed;
    }
    throw new CliJsonParseError(
      `opencode CLI 输出既不是整段 JSON 也不是可解析的 NDJSON（整段失败 + ${failedLines}/${lines.length} 行失败）`,
      tail(stdout, 400),
    );
  }
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}
