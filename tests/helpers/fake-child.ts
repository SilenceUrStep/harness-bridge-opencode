/**
 * tests/helpers/fake-child.ts — 伪造子进程工厂（离线单测：mock spawn，不拉起真实进程）。
 *
 * 播放时序与真实进程一致：stdout/stderr data 先于 close；kill(SIGTERM) 生效即 close；
 * ignoreSigterm 模拟「SIGTERM 被忽略，只有 SIGKILL 能杀」的超时宽限路径。
 */

import type { ChildProcessLike, SpawnImpl } from '../../src/core/types.js';

type CloseListener = (code: number | null, signal: NodeJS.Signals | null) => void;
type ErrorListener = (error: Error) => void;

export interface FakeChildOptions {
  stdout?: string;
  stderr?: string;
  /** 正常退出码（默认 0）；被 SIGKILL 时 close(null, 'SIGKILL') */
  exitCode?: number;
  /** 进程自己不退出：只有 kill 生效才 close（超时路径用） */
  hang?: boolean;
  /** SIGTERM 被忽略（超时宽限路径：SIGTERM → SIGKILL 两段击杀） */
  ignoreSigterm?: boolean;
  /** spawn 立即 error（ENOENT 模拟） */
  spawnError?: Error;
}

export interface FakeSpawnRecord {
  command: string | null;
  args: readonly string[] | null;
  options: { cwd?: string; env?: Record<string, string | undefined> } | null;
  /** 收到的 kill 信号序列（断言 SIGTERM→SIGKILL 两段终止） */
  kills: string[];
}

export interface FakeSpawn {
  spawnImpl: SpawnImpl;
  record: FakeSpawnRecord;
}

export function fakeSpawn(options: FakeChildOptions = {}): FakeSpawn {
  const record: FakeSpawnRecord = { command: null, args: null, options: null, kills: [] };

  const spawnImpl: SpawnImpl = (command, args, spawnOptions) => {
    record.command = command;
    record.args = args;
    record.options = spawnOptions ?? null;

    let killed = false;
    let exitCode: number | null = null;
    const closeListeners: CloseListener[] = [];
    const errorListeners: ErrorListener[] = [];

    const emitClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      exitCode = code;
      for (const listener of closeListeners) listener(code, signal);
    };

    const makeStream = (data: string) => {
      const listeners: Array<(chunk: unknown) => void> = [];
      return {
        on(event: string, listener: (chunk: unknown) => void): void {
          if (event === 'data') listeners.push(listener);
        },
        flush(): void {
          if (data !== '') {
            for (const listener of listeners) listener(data);
          }
        },
      };
    };
    const stdoutStream = makeStream(options.stdout ?? '');
    const stderrStream = makeStream(options.stderr ?? '');

    const child: ChildProcessLike = {
      stdout: stdoutStream as unknown as NodeJS.ReadableStream,
      stderr: stderrStream as unknown as NodeJS.ReadableStream,
      get killed(): boolean {
        return killed;
      },
      get exitCode(): number | null {
        return exitCode;
      },
      on(event: 'close' | 'error', listener: CloseListener | ErrorListener): unknown {
        if (event === 'close') closeListeners.push(listener as CloseListener);
        else errorListeners.push(listener as ErrorListener);
        if (event === 'error' && options.spawnError !== undefined) {
          setTimeout(() => (listener as ErrorListener)(options.spawnError as Error), 0);
        }
        return child;
      },
      kill(signal?: NodeJS.Signals | number): boolean {
        const sig = signal === undefined ? 'SIGTERM' : String(signal);
        record.kills.push(sig);
        if (options.spawnError !== undefined) return true;
        if (sig === 'SIGTERM' && options.ignoreSigterm === true) return true;
        killed = true;
        const closeSignal = (sig === 'SIGKILL' ? 'SIGKILL' : sig) as NodeJS.Signals;
        setTimeout(() => emitClose(options.exitCode ?? null, closeSignal), 0);
        return true;
      },
    };

    // 播放次序：data 先于 close（与真实进程一致）；error 与 close 互斥
    setTimeout(() => stdoutStream.flush(), 0);
    setTimeout(() => stderrStream.flush(), 0);
    if (options.hang !== true && options.spawnError === undefined) {
      setTimeout(() => emitClose(options.exitCode ?? 0, null), 0);
    }
    return child;
  };

  return { spawnImpl, record };
}
