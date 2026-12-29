/**
 * tests/opencode/cli.test.ts — CLI 兜底通道离线单测（mock spawn，不拉起真实 opencode）。
 */

import { describe, expect, it } from 'vitest';
import {
  CliError,
  CliJsonParseError,
  CliTimeoutError,
  DEFAULT_CLI_TIMEOUT_MS,
  parseCliJson,
  runCli,
  runCliJson,
} from '../../src/opencode/cli.js';
import { fakeSpawn } from '../helpers/fake-child.js';

describe('opencode/cli — runCli 进程生命周期', () => {
  it('默认 bin=opencode、参数透传、默认超时 120s（03 §3.1 禁 30-40s 误杀）', async () => {
    const { spawnImpl, record } = fakeSpawn({ stdout: '{"ok":true}' });
    const result = await runCli(['auth', 'list'], { spawnImpl });
    expect(record.command).toBe('opencode');
    expect(record.args).toEqual(['auth', 'list']);
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('{"ok":true}');
    expect(DEFAULT_CLI_TIMEOUT_MS).toBe(120_000);
  });

  it('cwd 与 env 透传（env 叠加 process.env）', async () => {
    const { spawnImpl, record } = fakeSpawn({ stdout: '' });
    await runCli(['--version'], { spawnImpl, cwd: '/tmp/ws', env: { HB_TAG: 'wb-dev' } });
    expect(record.options?.cwd).toBe('/tmp/ws');
    expect(record.options?.env?.['HB_TAG']).toBe('wb-dev');
    expect(record.options?.env?.['PATH']).toBeDefined();
  });

  it('stderr/stderrTail 与 durationMs 收集', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: 'out', stderr: 'warn line' });
    const result = await runCli(['service', 'status'], { spawnImpl });
    expect(result.stderr).toBe('warn line');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('空参数 → CliError', async () => {
    const { spawnImpl } = fakeSpawn({});
    await expect(runCli([], { spawnImpl })).rejects.toBeInstanceOf(CliError);
  });

  it('非法 timeoutMs → CliError', async () => {
    const { spawnImpl } = fakeSpawn({});
    await expect(runCli(['auth'], { spawnImpl, timeoutMs: 0 })).rejects.toBeInstanceOf(CliError);
  });

  it('spawn 失败（ENOENT）→ CliError 显性', async () => {
    const { spawnImpl } = fakeSpawn({ spawnError: new Error('spawn opencode ENOENT') });
    await expect(runCli(['auth'], { spawnImpl })).rejects.toThrow(CliError);
    await expect(runCli(['auth'], { spawnImpl })).rejects.toThrow('ENOENT');
  });
});

describe('opencode/cli — runCliJson 解析 policy', () => {
  it('整段 JSON 解析', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: '{"version":"2.4.5"}' });
    await expect(runCliJson(['--version'], { spawnImpl })).resolves.toEqual({ version: '2.4.5' });
  });

  it('NDJSON 回落（逐行 JSON 事件流 → 数组）', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: '{"type":"progress"}\n{"type":"result"}\n' });
    await expect(runCliJson(['run'], { spawnImpl })).resolves.toEqual([{ type: 'progress' }, { type: 'result' }]);
  });

  it('解析失败 → CliJsonParseError（含预览，显性）', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: 'totally not json' });
    try {
      await runCliJson(['auth', 'list'], { spawnImpl });
      throw new Error('预期抛出 CliJsonParseError');
    } catch (err) {
      expect(err).toBeInstanceOf(CliJsonParseError);
      expect((err as CliJsonParseError).stdoutPreview).toContain('totally');
    }
  });

  it('空输出 → CliJsonParseError', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: '' });
    await expect(runCliJson(['auth'], { spawnImpl })).rejects.toBeInstanceOf(CliJsonParseError);
  });

  it('非零退出 → CliError（附 stderr，错误显性传递）', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: '', stderr: 'unknown command', exitCode: 1 });
    try {
      await runCliJson(['nope'], { spawnImpl });
      throw new Error('预期抛出 CliError');
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).message).toContain('code=1');
      expect((err as CliError).message).toContain('unknown command');
    }
  });

  it('超时 → CliTimeoutError，且 SIGTERM→SIGKILL 两段终止（kill 序列）', async () => {
    const { spawnImpl, record } = fakeSpawn({ stdout: '', hang: true, ignoreSigterm: true });
    try {
      await runCliJson(['run'], { spawnImpl, timeoutMs: 40, killGraceMs: 20 });
      throw new Error('预期抛出 CliTimeoutError');
    } catch (err) {
      expect(err).toBeInstanceOf(CliTimeoutError);
      expect((err as CliTimeoutError).timeoutMs).toBe(40);
      expect(record.kills).toEqual(['SIGTERM', 'SIGKILL']);
    }
  });
});

describe('opencode/cli — parseCliJson 纯函数', () => {
  it('整段对象/数组', () => {
    expect(parseCliJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseCliJson('[1,2]')).toEqual([1, 2]);
  });

  it('NDJSON 混合空行', () => {
    expect(parseCliJson('{"a":1}\n\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('整段失败 + 全部行失败 → CliJsonParseError', () => {
    expect(() => parseCliJson('nope\nnope2')).toThrow(CliJsonParseError);
    expect(() => parseCliJson('')).toThrow(CliJsonParseError);
  });

  it('整段失败但部分行合法 → NDJSON 数组（合法行优先于报错）', () => {
    expect(parseCliJson('{"a":1}\nbad-line')).toEqual([{ a: 1 }]);
  });
});
