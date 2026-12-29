/**
 * tests/observability/notify.test.ts — notifyCommand 通知封装离线单测（spawn 注入 fake child，零真实进程）。
 */

import { describe, expect, it } from 'vitest';
import {
  buildNotifyEnv,
  HB_ENV_KEYS,
  runNotify,
  shellSpawnImpl,
  tail,
  NOTIFY_DEFAULT_TIMEOUT_MS,
} from '../../src/observability/notify.js';
import { fakeSpawn, type FakeSpawn } from '../helpers/fake-child.js';

describe('HB_* 环境变量注入（03 §2.4）', () => {
  it('payload 数字/空值规整为字符串，基础环境保留', () => {
    const env = buildNotifyEnv(
      { taskId: 'hboc_1', tag: 'wb-dev', status: 'failed', exitCode: 1, durationMs: 240_000, logFile: '/log/x' },
      { BASE: 'kept' },
    );
    expect(env['BASE']).toBe('kept');
    expect(env[HB_ENV_KEYS.taskId]).toBe('hboc_1');
    expect(env[HB_ENV_KEYS.tag]).toBe('wb-dev');
    expect(env[HB_ENV_KEYS.status]).toBe('failed');
    expect(env[HB_ENV_KEYS.exitCode]).toBe('1');
    expect(env[HB_ENV_KEYS.duration]).toBe('240000');
    expect(env[HB_ENV_KEYS.logFile]).toBe('/log/x');
  });

  it('空字段 → 空串（不注入 undefined 污染 shell）', () => {
    const env = buildNotifyEnv({}, {});
    expect(env[HB_ENV_KEYS.taskId]).toBe('');
    expect(env[HB_ENV_KEYS.exitCode]).toBe('');
    expect(env[HB_ENV_KEYS.duration]).toBe('');
    expect(env[HB_ENV_KEYS.logFile]).toBe('');
  });
});

describe('runNotify 执行语义', () => {
  it('未配置 notifyCommand → noop 显性标注（不执行不吞掉）', async () => {
    const result = await runNotify({ command: undefined, payload: {} });
    expect(result).toMatchObject({ requested: false, noop: true, delivered: false });
    expect(result.note).toContain('未配置');
  });

  it('空白串命令同 noop（防手滑空配置）', async () => {
    const result = await runNotify({ command: '   ', payload: {} });
    expect(result.noop).toBe(true);
  });

  it('命令执行成功（exit=0）→ delivered=true + 输出尾部收集 + env 注入', async () => {
    const fake: FakeSpawn = fakeSpawn({ stdout: 'ok-output' });
    const result = await runNotify({
      command: 'echo done',
      payload: { taskId: 'hboc_9', status: 'failed' },
      spawnImpl: fake.spawnImpl,
      env: {},
    });
    expect(result).toMatchObject({ requested: true, delivered: true, noop: false, exitCode: 0 });
    expect(result.stdoutTail).toBe('ok-output');
    expect(fake.record.command).toBe('/bin/sh');
    expect(fake.record.args?.[0]).toBe('-c');
    expect(fake.record.args?.[1]).toBe('echo done');
    expect(fake.record.options?.env?.[HB_ENV_KEYS.taskId]).toBe('hboc_9');
    expect(fake.record.options?.env?.[HB_ENV_KEYS.status]).toBe('failed');
  });

  it('非零退出 → delivered=false + 显性 note（待重试/落盘）', async () => {
    const fake = fakeSpawn({ exitCode: 3, stderr: 'no display' });
    const result = await runNotify({
      command: 'notify-send',
      payload: {},
      spawnImpl: fake.spawnImpl,
      env: {},
    });
    expect(result.delivered).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.note).toContain('非零退出');
    expect(result.stderrTail).toBe('no display');
  });

  it("child 'error' 事件 → delivered=false（bash 不存在不崩宿主）", async () => {
    const fake = fakeSpawn({ spawnError: new Error('spawn bash ENOENT') });
    const result = await runNotify({
      command: 'bash -c x',
      payload: {},
      spawnImpl: fake.spawnImpl,
      env: {},
    });
    expect(result.delivered).toBe(false);
    expect(result.note).toContain('ENOENT');
    expect(fake.record.kills.length).toBe(0); // error 路径不误杀
  });

  it('spawn 同步 throw → delivered=false 不冒泡', async () => {
    const result = await runNotify({
      command: 'x',
      payload: {},
      spawnImpl: () => {
        throw new Error('sync boom');
      },
      env: {},
    });
    expect(result.delivered).toBe(false);
    expect(result.note).toContain('spawn 失败');
  });

  it('超时 → SIGTERM kill + delivered=false（不拖长主流程）', async () => {
    const fake = fakeSpawn({ hang: true });
    const result = await runNotify({
      command: 'sleep 99',
      payload: {},
      spawnImpl: fake.spawnImpl,
      timeoutMs: 30,
      env: {},
    });
    expect(result.delivered).toBe(false);
    expect(result.note).toContain('超时');
    expect(fake.record.kills).toContain('SIGTERM');
  });

  it('cwd 透传给 spawn', async () => {
    const fake = fakeSpawn({});
    await runNotify({ command: 'true', payload: {}, spawnImpl: fake.spawnImpl, env: {}, cwd: '/tmp' });
    expect(fake.record.options?.cwd).toBe('/tmp');
  });

  it('默认超时常量 30s（03 §5.1 口径）', () => {
    expect(NOTIFY_DEFAULT_TIMEOUT_MS).toBe(30_000);
  });

  it('输出尾部截断：超 2000 字符保留尾部 + 省略号', () => {
    expect(tail('x'.repeat(2500))).toHaveLength(2001);
    expect(tail('short')).toBe('short');
  });
});

describe('shellSpawnImpl 默认通道', () => {
  it('/bin/sh -c 真实执行 printf（本机 shell，无外部依赖）', async () => {
    const child = shellSpawnImpl('/bin/sh', ['-c', 'printf hboc-smoke'], {});
    await new Promise<void>((resolve) => {
      child.on('close', () => resolve());
      child.stdout?.on('data', (chunk: unknown) => {
        expect(String(chunk)).toBe('hboc-smoke');
      });
    });
  });
});
