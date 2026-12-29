/**
 * tests/opencode/pitfalls.test.ts — 已知坑防御离线单测（03 §3.4 落地 4 条）。
 */

import { describe, expect, it } from 'vitest';
import {
  analyzeHeadlessPermissionReject,
  assertEventBackedConclusion,
  assertFiveStepComplete,
  assertOpencodeBinIntact,
  ConfigRawWriteError,
  ExitCodeEvidenceError,
  FIVE_STEP_NAMES,
  OpencodeBinDamagedError,
  resolveMcpHealth,
  verifyOpencodeBin,
  type BinExecutor,
} from '../../src/opencode/pitfalls.js';

describe('pitfalls #1 — mcp list 假阴性（健康结论以实跑为准）', () => {
  it('有实跑探活（live）→ reliable 结论', () => {
    const conclusion = resolveMcpHealth({ probe: { healthy: true, source: 'live', error: null, checkedAt: 1 } });
    expect(conclusion).toMatchObject({ healthy: true, reliable: true, basis: 'real-run' });
  });

  it('有实跑探活（cache）→ 仍是 real-run（缓存是实跑的产物）', () => {
    const conclusion = resolveMcpHealth({ probe: { healthy: true, source: 'cache', error: null, checkedAt: 1 } });
    expect(conclusion.basis).toBe('real-run');
    expect(conclusion.reliable).toBe(true);
  });

  it('实跑失败 → healthy=false 且 reliable（可作告警依据）', () => {
    const conclusion = resolveMcpHealth({ probe: { healthy: false, source: 'live', error: 'tool timeout', checkedAt: 1 } });
    expect(conclusion.healthy).toBe(false);
    expect(conclusion.reason).toContain('tool timeout');
  });

  it('只有 list 状态 → reliable=false、healthy=null（假阴性不作结论）', () => {
    const conclusion = resolveMcpHealth({ listStatus: 'connected' });
    expect(conclusion).toMatchObject({ healthy: null, reliable: false, basis: 'list-only' });
    expect(conclusion.reason).toContain('假阴性');
    expect(conclusion.reason).toContain('connected');
  });

  it('无数据源 → none', () => {
    expect(resolveMcpHealth({})).toMatchObject({ basis: 'none', reliable: false });
  });
});

describe('pitfalls #2 — npm 同名 bin 卸载连带符号链接', () => {
  function fakeExec(whichStdout: string, versionStdout: string, options: { whichFail?: boolean; versionFail?: boolean } = {}): {
    exec: BinExecutor;
    commands: string[][];
  } {
    const commands: string[][] = [];
    const exec: BinExecutor = async (command, args) => {
      commands.push([command, ...args]);
      if (command === 'which') {
        if (options.whichFail === true) return { stdout: '', stderr: '', exitCode: 1 };
        return { stdout: whichStdout, stderr: '', exitCode: 0 };
      }
      if (options.versionFail === true) return { stdout: '', stderr: 'cannot execute binary file', exitCode: 126 };
      return { stdout: versionStdout, stderr: '', exitCode: 0 };
    };
    return { exec, commands };
  }

  it('正常链路：which 解析路径 + --version 实跑 → ok', async () => {
    const { exec, commands } = fakeExec('/usr/local/bin/opencode\n', '2.4.5\n');
    const result = await verifyOpencodeBin({ exec, bin: 'opencode' });
    expect(result).toMatchObject({ ok: true, binPath: '/usr/local/bin/opencode', version: '2.4.5' });
    expect(result.checks).toEqual({ which: true, version: true });
    expect(commands[0]).toEqual(['which', 'opencode']);
    expect(commands[1]).toEqual(['/usr/local/bin/opencode', '--version']);
  });

  it('which 未解析到 → ok=false（提示符号链接连带卸载）', async () => {
    const { exec } = fakeExec('', '', { whichFail: true });
    const result = await verifyOpencodeBin({ exec });
    expect(result.ok).toBe(false);
    expect(result.binPath).toBeNull();
    expect(result.error).toContain('符号链接');
  });

  it('bin 存在但不可执行 → ok=false（版本步失败）', async () => {
    const { exec } = fakeExec('/usr/local/bin/opencode', '', { versionFail: true });
    const result = await verifyOpencodeBin({ exec });
    expect(result.ok).toBe(false);
    expect(result.checks.which).toBe(true);
    expect(result.checks.version).toBe(false);
  });

  it('expectedVersion 附带校验：满足/不满足', async () => {
    const ok = await verifyOpencodeBin({ exec: fakeExec('/bin/opencode', '2.4.5').exec, expectedVersion: '2.4.0' });
    expect(ok.ok).toBe(true);
    const bad = await verifyOpencodeBin({ exec: fakeExec('/bin/opencode', '2.3.9').exec, expectedVersion: '2.4.0' });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('2.4.0');
  });

  it('assertOpencodeBinIntact：通过不抛；失败抛 OpencodeBinDamagedError 携带明细', () => {
    expect(() =>
      assertOpencodeBinIntact({ ok: true, binPath: '/bin/oc', version: '2.4.5', error: null, checks: { which: true, version: true } }),
    ).not.toThrow();
    const bad = { ok: false, binPath: null, version: null, error: '链接丢失', checks: { which: false, version: false } };
    try {
      assertOpencodeBinIntact(bad);
      throw new Error('预期抛出 OpencodeBinDamagedError');
    } catch (err) {
      expect(err).toBeInstanceOf(OpencodeBinDamagedError);
      expect((err as OpencodeBinDamagedError).result).toBe(bad);
    }
  });
});

describe('pitfalls #3 — headless 权限默认 reject（事件流解析，退出码仅辅助）', () => {
  it('permission 事件 → suspect + advice 指向 permission reply API', () => {
    const finding = analyzeHeadlessPermissionReject([
      { kind: 'progress', text: 'working' },
      { kind: 'permission', raw: { tool: 'bash' } },
    ]);
    expect(finding.suspect).toBe(true);
    expect(finding.evidence).toHaveLength(1);
    expect(finding.advice).toContain('permission');
    expect(finding.advice).toContain('reply');
  });

  it('error 事件提及权限 / stderr 提及权限 → suspect', () => {
    const finding = analyzeHeadlessPermissionReject(
      [{ kind: 'error', message: 'permission denied: bash' }],
      { stderr: 'Error: permission denied' },
    );
    expect(finding.suspect).toBe(true);
    expect(finding.evidence).toHaveLength(2);
  });

  it('正常事件流（有 result）→ suspect=false', () => {
    const finding = analyzeHeadlessPermissionReject([
      { kind: 'progress', text: 'p' },
      { kind: 'result', text: 'done' },
    ]);
    expect(finding.suspect).toBe(false);
    expect(finding.evidence).toHaveLength(0);
  });

  it('type 前缀 permission.* 也识别（type 字段口径）', () => {
    const finding = analyzeHeadlessPermissionReject([{ type: 'permission.request', tool: 'edit' }]);
    expect(finding.suspect).toBe(true);
  });

  it('assertEventBackedConclusion：result/error 结论必须事件支撑；timeout 结论必须 timedOut', () => {
    expect(() =>
      assertEventBackedConclusion({ conclusion: 'result', hasResultEvent: true, hasErrorEvent: false, timedOut: false, exitCode: 0 }),
    ).not.toThrow();
    expect(() =>
      assertEventBackedConclusion({ conclusion: 'result', hasResultEvent: false, hasErrorEvent: false, timedOut: false, exitCode: 0 }),
    ).toThrow(ExitCodeEvidenceError);
    expect(() =>
      assertEventBackedConclusion({ conclusion: 'error', hasResultEvent: false, hasErrorEvent: true, timedOut: false, exitCode: 1 }),
    ).not.toThrow();
    expect(() =>
      assertEventBackedConclusion({ conclusion: 'error', hasResultEvent: false, hasErrorEvent: false, timedOut: false, exitCode: 1 }),
    ).toThrow(ExitCodeEvidenceError);
    expect(() =>
      assertEventBackedConclusion({ conclusion: 'timeout', hasResultEvent: false, hasErrorEvent: false, timedOut: true }),
    ).not.toThrow();
    expect(() =>
      assertEventBackedConclusion({ conclusion: 'timeout', hasResultEvent: false, hasErrorEvent: false, timedOut: false }),
    ).toThrow(ExitCodeEvidenceError);
  });
});

describe('pitfalls #4 — config 裸改（五步写流程强制）', () => {
  it('五步全 true → 通过', () => {
    expect(() =>
      assertFiveStepComplete({ read: true, mutate: true, validate: true, write: true, reload: true, readBack: true }),
    ).not.toThrow();
    expect(FIVE_STEP_NAMES).toEqual(['read', 'mutate', 'validate', 'write', 'reload', 'readBack']);
  });

  it('缺步 → ConfigRawWriteError 列全缺失步骤并引用铁律', () => {
    try {
      assertFiveStepComplete({ read: true, mutate: true, write: true });
      throw new Error('预期抛出 ConfigRawWriteError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigRawWriteError);
      const error = err as ConfigRawWriteError;
      expect(error.missing).toEqual(['validate', 'reload', 'readBack']);
      expect(error.message).toContain('裸改');
      expect(error.message).toContain('铁律');
    }
  });

  it('undefined/false 一律视为未完成', () => {
    expect(() => assertFiveStepComplete({ read: true, mutate: true, validate: true, write: true, reload: false, readBack: undefined })).toThrow(ConfigRawWriteError);
    expect(() => assertFiveStepComplete({})).toThrow(ConfigRawWriteError);
  });
});
