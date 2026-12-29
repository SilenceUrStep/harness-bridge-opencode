/**
 * tests/tools/oc-assets.test.ts — oc_assets 离线单测。
 * 覆盖：路径安全纯函数（validateAssetPath/assetApiName）、inventory 读直通（3 API + rules 扫描）、
 * visibility-check（磁盘 vs API 清单——cwd 可见性自检）、distribute dry-run 默认（零写零台账）、
 * apply 两段式（写前备份 → 写入 → 写后 API 比对；越界显性拒绝）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assetApiName,
  ocAssetsExecute,
  validateAssetPath,
} from '../../src/tools/oc-assets.js';
import { captureClient, type CapturedClient } from '../helpers/mock-client.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';

let env: TestRuntime;
let captured: CapturedClient;

beforeEach(() => {
  captured = captureClient(() => []);
  env = makeTestRuntime({ mgmtDeps: { clientFactory: () => captured.client } });
});
afterEach(() => {
  env.ledger.close();
  rmSync(env.dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const ws = join(env.dir, 'ws');
  mkdirSync(join(ws, '.opencode', 'command'), { recursive: true });
  return ws;
}

describe('validateAssetPath / assetApiName（纯函数）', () => {
  it('合法路径：<root>/<rest>，root ∈ agent|command|skill|rules', () => {
    expect(validateAssetPath('command/review.md')).toEqual({ ok: true, root: 'command', rest: 'review.md' });
    expect(validateAssetPath('agent/coder.md')).toEqual({ ok: true, root: 'agent', rest: 'coder.md' });
    expect(validateAssetPath('skill/foo/SKILL.md')).toEqual({ ok: true, root: 'skill', rest: 'foo/SKILL.md' });
    expect(validateAssetPath('rules/naming.md')).toEqual({ ok: true, root: 'rules', rest: 'naming.md' });
  });

  it('拒绝：绝对路径 / 目录穿越 / 空段 / 未知 root / 缺文件名', () => {
    expect(validateAssetPath('/etc/passwd').ok).toBe(false);
    expect(validateAssetPath('command/../secret').ok).toBe(false);
    expect(validateAssetPath('../evil.md').ok).toBe(false);
    expect(validateAssetPath('command//x.md').ok).toBe(false);
    expect(validateAssetPath('foo/bar.md').ok).toBe(false);
    expect(validateAssetPath('command').ok).toBe(false);
    expect(validateAssetPath('').ok).toBe(false);
  });

  it('assetApiName：agent/command 取文件名去 .md；skill 取首段目录名', () => {
    expect(assetApiName('command', 'review.md')).toBe('review');
    expect(assetApiName('agent', 'coder.md')).toBe('coder');
    expect(assetApiName('skill', 'foo/SKILL.md')).toBe('foo');
  });
});

describe('oc_assets 读直通（inventory / visibility-check）', () => {
  it('inventory：3 只读 API + rules 目录扫描；零台账写', async () => {
    const ws = makeWorkspace();
    mkdirSync(join(ws, '.opencode', 'rules'), { recursive: true });
    writeFileSync(join(ws, '.opencode', 'rules', 'rule-a.md'), 'a');
    writeFileSync(join(ws, '.opencode', 'rules', '.hidden'), 'h');
    captured = captureClient((call) => {
      if (call.url.endsWith('/api/agent')) return [{ name: 'coder' }];
      if (call.url.endsWith('/api/command')) return [{ name: 'review' }];
      if (call.url.endsWith('/api/skill')) return [{ name: 'kb' }];
      return [];
    });
    const result = await ocAssetsExecute(env.deps, { action: 'inventory', workspace: ws }, {});
    if (!('agents' in result)) throw new Error('应为 inventory 结果');
    expect(result.agents.map((a) => a.name)).toEqual(['coder']);
    expect(result.commands.map((c) => c.name)).toEqual(['review']);
    expect(result.skills.map((s) => s.name)).toEqual(['kb']);
    expect(result.rules.files).toEqual(['rule-a.md']);
    expect(captured.calls.every((call) => call.method === 'GET')).toBe(true);
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('inventory 缺 workspace：rules 不扫描并在 notes 显性标注（API 三类照常）', async () => {
    captured = captureClient((call) => {
      if (call.url.endsWith('/api/agent')) return [{ name: 'coder' }];
      if (call.url.endsWith('/api/command')) return [];
      if (call.url.endsWith('/api/skill')) return [];
      return [];
    });
    const result = await ocAssetsExecute(env.deps, {}, {});
    if (!('rules' in result)) throw new Error('应为 inventory 结果');
    expect(result.rules.workspace).toBeNull();
    expect(result.notes.join('\n')).toContain('workspace');
  });

  it('visibility-check：磁盘命令 vs API 清单比对（missing = cwd 不加载信号）', async () => {
    const ws = makeWorkspace();
    writeFileSync(join(ws, '.opencode', 'command', 'deploy.md'), '---\ndescription: d\n---\nbody');
    writeFileSync(join(ws, '.opencode', 'command', 'old.md'), 'stale');
    captured = captureClient((call) => {
      if (call.url.endsWith('/api/command')) return [{ name: 'deploy' }];
      return [];
    });
    const result = await ocAssetsExecute(env.deps, { action: 'visibility-check', workspace: ws }, {});
    if (!('visible' in result) || 'error' in result) throw new Error('应为 visibility-check 结果');
    expect(result.diskFiles).toEqual(['deploy.md', 'old.md']);
    expect(result.visible).toEqual(['deploy']);
    expect(result.missingFromApi).toEqual(['old']);
    expect(result.note).toContain('cwd');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('visibility-check 缺 workspace 显性报错', async () => {
    const result = await ocAssetsExecute(env.deps, { action: 'visibility-check' }, {});
    expect('error' in result && result.error).toContain('workspace');
  });
});

describe('oc_assets distribute（dry-run 默认 → apply 两段式）', () => {
  it('dry-run（apply 缺省）：只出计划，零写盘、零台账', async () => {
    const ws = makeWorkspace();
    const result = await ocAssetsExecute(
      env.deps,
      { action: 'distribute', workspace: ws, files: [{ path: 'command/new.md', content: 'X' }] },
      {},
    );
    if (!('dryRun' in result) || result.dryRun !== true) throw new Error('缺省应为 dry-run');
    expect(result.plan?.length).toBe(1);
    expect(result.plan?.[0]?.op).toBe('create');
    expect(existsSync(join(ws, '.opencode', 'command', 'new.md'))).toBe(false);
    expect(env.ledger.listTasks({}).length).toBe(0);
    expect(captured.calls.length).toBe(0);
  });

  it('apply + 确认闸门：首挂起不落盘；token 执行 → 备份覆盖文件 → 写入 → API 比对；卡 success', async () => {
    const ws = makeWorkspace();
    writeFileSync(join(ws, '.opencode', 'command', 'keep.md'), 'OLD');
    captured = captureClient((call) => {
      if (call.url.endsWith('/api/command')) return [{ name: 'keep' }, { name: 'new-one' }];
      return [];
    });
    const files = [
      { path: 'command/keep.md', content: 'NEW' },
      { path: 'command/new-one.md', content: 'HELLO' },
    ];
    const first = await ocAssetsExecute(env.deps, { action: 'distribute', workspace: ws, files, apply: true }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('apply 应走确认闸门挂起');
    expect(readFileSync(join(ws, '.opencode', 'command', 'keep.md'), 'utf8')).toBe('OLD'); // 未落盘
    expect(first.pendingConfirm.affects.join(' ')).toContain('覆盖');
    expect(first.pendingConfirm.affects.join(' ')).toContain('新建');

    const second = await ocAssetsExecute(
      env.deps,
      { action: 'distribute', workspace: ws, files, apply: true, confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    expect(readFileSync(join(ws, '.opencode', 'command', 'keep.md'), 'utf8')).toBe('NEW');
    expect(readFileSync(join(ws, '.opencode', 'command', 'new-one.md'), 'utf8')).toBe('HELLO');
    // 写前备份：backupDir/assets/<stamp>/command/keep.md 内容 = OLD
    const applied = second.applied as Array<{ path: string; backupPath: string | null; apiVisible: boolean | null }>;
    const keep = applied.find((item) => item.path === 'command/keep.md');
    expect(keep?.backupPath).toBeTruthy();
    expect(readFileSync(keep?.backupPath as string, 'utf8')).toBe('OLD');
    const created = applied.find((item) => item.path === 'command/new-one.md');
    expect(created?.backupPath).toBeNull();
    // 写后 API 比对：两个命令都出现在清单
    expect(keep?.apiVisible).toBe(true);
    expect(created?.apiVisible).toBe(true);
    const card = env.ledger.getTask(second.cardId);
    expect(card?.status).toBe('success');
    expect(card?.tag).toBe('mgmt:assets');
  });

  it('路径越界/未知 root 在闸门前显性拒绝（零台账卡）', async () => {
    const ws = makeWorkspace();
    const escape = await ocAssetsExecute(
      env.deps,
      { action: 'distribute', workspace: ws, files: [{ path: 'command/../secret.md', content: 'X' }], apply: true, confirm: 'auto' },
      {},
    );
    expect('error' in escape && escape.error).toContain('穿越');
    const dotdot = await ocAssetsExecute(
      env.deps,
      { action: 'distribute', workspace: ws, files: [{ path: '../evil.md', content: 'X' }] },
      {},
    );
    expect('error' in dotdot && dotdot.error).toContain('agent|command|skill|rules'); // 首段即 root 校验
    const wrongRoot = await ocAssetsExecute(
      env.deps,
      { action: 'distribute', workspace: ws, files: [{ path: 'secret/x.md', content: 'X' }] },
      {},
    );
    expect('error' in wrongRoot && wrongRoot.error).toContain('agent|command|skill|rules');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('distribute 缺 workspace / 缺 files 显性报错', async () => {
    const noWs = await ocAssetsExecute(env.deps, { action: 'distribute', files: [{ path: 'command/a.md', content: 'x' }] }, {});
    expect('error' in noWs && noWs.error).toContain('workspace');
    const ws = makeWorkspace();
    const noFiles = await ocAssetsExecute(env.deps, { action: 'distribute', workspace: ws }, {});
    expect('error' in noFiles && noFiles.error).toContain('files 参数');
  });
});

describe('oc_assets API 比对失败不误伤写盘结果', () => {
  it('API 比对抛错 → apiVisible null + apiNotes 留痕，卡仍 success', async () => {
    const ws = makeWorkspace();
    captured = captureClient((call) => {
      if (call.url.endsWith('/api/command')) {
        // 分发执行体走文件写盘；执行后的只读比对阶段抛网络错（挂起阶段不发任何 API 请求）
        throw new TypeError('fetch failed');
      }
      return [];
    });
    const files = [{ path: 'command/x.md', content: 'X' }];
    const first = await ocAssetsExecute(env.deps, { action: 'distribute', workspace: ws, files, apply: true }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应挂起');
    const second = await ocAssetsExecute(
      env.deps,
      { action: 'distribute', workspace: ws, files, apply: true, confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    expect(existsSync(join(ws, '.opencode', 'command', 'x.md'))).toBe(true);
    const applied = second.applied as Array<{ apiVisible: boolean | null }>;
    expect(applied[0]?.apiVisible).toBeNull();
    expect((second.apiNotes as string[] | undefined)?.join(' ')).toContain('比对失败');
    expect(env.ledger.getTask(second.cardId)?.status).toBe('success');
  });
});

// 执行体主入口（ocAssetsExecute）已全档覆盖；无额外烟测块
