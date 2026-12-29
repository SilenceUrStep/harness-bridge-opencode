/**
 * tests/runner/headless.test.ts — headless 兜底离线单测：伪造事件流 fixture 解析 + mock spawn 进程生命周期。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildHeadlessArgs,
  classifyHeadlessEventKind,
  HeadlessError,
  HEADLESS_FORMAT_FLAG,
  parseHeadlessEventLine,
  parseHeadlessEventStream,
  runHeadless,
} from '../../src/runner/headless.js';
import { fakeSpawn } from '../helpers/fake-child.js';

const FIXTURE_DIR = join(import.meta.dirname, 'fixtures', 'headless');

function fixture(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), 'utf8');
}

describe('runner/headless — 命令拼装（--json 不存在，正确标志 --format json）', () => {
  it('buildHeadlessArgs：run -p <task> --format json', () => {
    expect(HEADLESS_FORMAT_FLAG).toBe('--format');
    expect(buildHeadlessArgs('修复构建')).toEqual(['run', '-p', '修复构建', '--format', 'json']);
    expect(buildHeadlessArgs('x').join(' ')).not.toContain('--json');
  });

  it('空任务书 → HeadlessError', () => {
    expect(() => buildHeadlessArgs('')).toThrow(HeadlessError);
    expect(() => buildHeadlessArgs('  ')).toThrow(HeadlessError);
  });
});

describe('runner/headless — 事件流解析（伪造 fixture）', () => {
  it('progress-result fixture：kind 序列与文本提取', () => {
    const parsed = parseHeadlessEventStream(fixture('progress-result.ndjson'));
    expect(parsed.malformed).toHaveLength(0);
    expect(parsed.events.map((event) => event.kind)).toEqual(['progress', 'progress', 'result']);
    expect(parsed.events[2]?.text).toBe('任务完成：2 个文件已修改');
  });

  it('error fixture：error 事件 message 提取', () => {
    const parsed = parseHeadlessEventStream(fixture('error.ndjson'));
    const errorEvent = parsed.events.find((event) => event.kind === 'error');
    expect(errorEvent?.message).toBe('build failed: type error in src/x.ts');
  });

  it('permission-reject fixture：permission 事件识别（坑防御 #3 挂点）', () => {
    const parsed = parseHeadlessEventStream(fixture('permission-reject.ndjson'));
    expect(parsed.events.map((event) => event.kind)).toEqual(['permission', 'progress', 'error']);
    expect(parsed.events[0]?.raw['tool']).toBe('bash');
  });

  it('malformed fixture：噪音行显性收集（banner + 坏行），合法事件不丢', () => {
    const parsed = parseHeadlessEventStream(fixture('malformed.ndjson'));
    expect(parsed.events.map((event) => event.kind)).toEqual(['progress', 'result']);
    expect(parsed.malformed).toEqual(['opencode v2.4.5 headless run', '{bad json line']);
  });

  it('空行跳过；parseHeadlessEventLine：空白 → null，非 JSON → 抛，非对象 → 抛', () => {
    expect(parseHeadlessEventLine('')).toBeNull();
    expect(parseHeadlessEventLine('   ')).toBeNull();
    expect(() => parseHeadlessEventLine('not json')).toThrow(/非 JSON/);
    expect(() => parseHeadlessEventLine('[1,2]')).toThrow(/不是 JSON 对象/);
  });

  it('classifyHeadlessEventKind：type 直判 + 字段兜底 + unknown 不猜', () => {
    expect(classifyHeadlessEventKind({ type: 'progress' })).toBe('progress');
    expect(classifyHeadlessEventKind({ type: 'RESULT' })).toBe('result');
    expect(classifyHeadlessEventKind({ type: 'permission.reply' })).toBe('permission');
    expect(classifyHeadlessEventKind({ error: 'boom' })).toBe('error');
    expect(classifyHeadlessEventKind({ permission: { tool: 'edit' } })).toBe('permission');
    expect(classifyHeadlessEventKind({ anything: 1 })).toBe('unknown');
  });
});

describe('runner/headless — runHeadless（mock spawn 生命周期）', () => {
  it('happy path：fixture 事件流 → outcome=result（结论来自事件流，退出码仅辅助）', async () => {
    const stdout = fixture('progress-result.ndjson');
    const { spawnImpl, record } = fakeSpawn({ stdout, exitCode: 7 });
    const result = await runHeadless('修复构建', { spawnImpl });
    expect(record.command).toBe('opencode');
    expect(record.args).toEqual(['run', '-p', '修复构建', '--format', 'json']);
    expect(result.outcome).toBe('result');
    expect(result.exitCode).toBe(7);
    expect(result.resultText).toBe('任务完成：2 个文件已修改');
    expect(result.progressCount).toBe(2);
    expect(result.permissionCount).toBe(0);
    expect(result.malformedLineCount).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('error 事件 → outcome=error + errorText', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: fixture('error.ndjson'), exitCode: 1 });
    const result = await runHeadless('t', { spawnImpl });
    expect(result.outcome).toBe('error');
    expect(result.errorText).toBe('build failed: type error in src/x.ts');
  });

  it('权限事件计数（坑防御 #3 识别挂点）+ stderr 捕获', async () => {
    const { spawnImpl } = fakeSpawn({
      stdout: fixture('permission-reject.ndjson'),
      stderr: 'permission denied',
      exitCode: 1,
    });
    const result = await runHeadless('t', { spawnImpl });
    expect(result.permissionCount).toBe(1);
    expect(result.stderrTail).toBe('permission denied');
    expect(result.outcome).toBe('error');
  });

  it('超时：SIGTERM→宽限→SIGKILL 两段终止，outcome=timeout（与退出码无关）', async () => {
    const { spawnImpl, record } = fakeSpawn({ stdout: '{"type":"progress","text":"卡住"}', hang: true, ignoreSigterm: true });
    const result = await runHeadless('t', { spawnImpl, timeoutMs: 40, killGraceMs: 20 });
    expect(result.timedOut).toBe(true);
    expect(result.outcome).toBe('timeout');
    expect(result.signal).toBe('SIGKILL');
    expect(record.kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result.exitCode).toBeNull();
  });

  it('退出码 0 但无事件 → outcome=unknown（退出码不可判成功，坑防御 #3）', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: '', exitCode: 0 });
    const result = await runHeadless('t', { spawnImpl });
    expect(result.outcome).toBe('unknown');
    expect(result.exitCode).toBe(0);
    expect(result.events).toHaveLength(0);
  });

  it('退出码 1 但有 result 事件 → outcome=result（事件流优先于退出码）', async () => {
    const { spawnImpl } = fakeSpawn({ stdout: '{"type":"result","text":"done"}', exitCode: 1 });
    const result = await runHeadless('t', { spawnImpl });
    expect(result.outcome).toBe('result');
  });

  it('spawn 失败 → HeadlessError（显性）', async () => {
    const { spawnImpl } = fakeSpawn({ spawnError: new Error('spawn opencode ENOENT') });
    await expect(runHeadless('t', { spawnImpl })).rejects.toThrow(HeadlessError);
  });

  it('空任务书 → HeadlessError；cwd/env 透传（标签 env 注入点）', async () => {
    const { spawnImpl, record } = fakeSpawn({ stdout: '' });
    await expect(runHeadless(' ', { spawnImpl })).rejects.toThrow(HeadlessError);
    await runHeadless('合法任务', { spawnImpl, cwd: '/ws', env: { HB_TAG: 'audit' } });
    expect(record.options?.cwd).toBe('/ws');
    expect(record.options?.env?.['HB_TAG']).toBe('audit');
  });

  it('stdoutTail 截断保留尾部', async () => {
    const longLine = `{"type":"progress","text":"${'x'.repeat(3000)}"}`;
    const { spawnImpl } = fakeSpawn({ stdout: longLine });
    const result = await runHeadless('t', { spawnImpl });
    expect(result.stdoutTail?.startsWith('…')).toBe(true);
    expect(result.stdoutTail?.length).toBeLessThanOrEqual(2001);
  });
});
