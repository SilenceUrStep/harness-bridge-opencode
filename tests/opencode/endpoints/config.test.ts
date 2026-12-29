/**
 * tests/opencode/endpoints/config.test.ts — 配置域离线单测：读 + 五步写流程（mock fetch + tmp 备份目录）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectLeafPaths,
  ConfigWriteError,
  deepMergeConfig,
  getValueAtPath,
  readConfig,
  writeConfigFiveStep,
} from '../../../src/opencode/endpoints/config.js';
import { EndpointShapeError } from '../../../src/opencode/endpoints/shared.js';
import { captureClient } from '../../helpers/mock-client.js';

describe('opencode/endpoints/config — 读取与纯函数', () => {
  it('readConfig：GET /api/config + 对象归一化', async () => {
    const { client, calls } = captureClient(() => ({ model: 'glm' }));
    const config = await readConfig(client);
    expect(config).toEqual({ model: 'glm' });
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/config');
  });

  it('readConfig：非对象响应显性报错', async () => {
    const { client } = captureClient(() => [1, 2]);
    await expect(readConfig(client)).rejects.toBeInstanceOf(EndpointShapeError);
  });

  it('deepMergeConfig：对象深合并 / 标量替换 / 数组整体替换', () => {
    const merged = deepMergeConfig(
      { a: { b: 1, c: 2 }, list: [1, 2], keep: 'x' },
      { a: { b: 9 }, list: [3], added: true },
    );
    expect(merged).toEqual({ a: { b: 9, c: 2 }, list: [3], keep: 'x', added: true });
  });

  it('deepMergeConfig：null 覆盖（显式清空语义），不误伤原对象', () => {
    const base = { a: { b: 1 } };
    const merged = deepMergeConfig(base, { a: null });
    expect(merged).toEqual({ a: null });
    expect(base).toEqual({ a: { b: 1 } });
  });

  it('collectLeafPaths：叶子收集（空对象与数组均视为叶子）', () => {
    const paths = collectLeafPaths({ a: { b: 1 }, c: {}, d: [1, 2], e: 'x' });
    expect(paths.map((path) => path.join('.'))).toEqual(['a.b', 'c', 'd', 'e']);
  });

  it('getValueAtPath：深取与缺失', () => {
    const record = { a: { b: 1 } };
    expect(getValueAtPath(record, ['a', 'b'])).toBe(1);
    expect(getValueAtPath(record, ['a', 'missing'])).toBeUndefined();
    expect(getValueAtPath(record, ['x', 'y'])).toBeUndefined();
  });
});

describe('opencode/endpoints/config — 五步写流程（03 §3.2）', () => {
  const tmpDirs: string[] = [];

  function newBackupDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'hboc-config-'));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** 服务端模拟：GET 返回当前配置；PATCH 应用补丁；POST reload 视为生效 */
  function mergeableServer(initial: Record<string, unknown>, options: { failPatch?: boolean; failReload?: boolean } = {}) {
    let serverConfig: Record<string, unknown> = { ...initial };
    return captureClient((call) => {
      if (call.method === 'GET' && call.url.endsWith('/api/config')) return serverConfig;
      if (call.method === 'PATCH' && call.url.endsWith('/api/experimental/config')) {
        if (options.failPatch === true) return new Response(JSON.stringify({ error: 'patch rejected' }), { status: 500 });
        serverConfig = deepMergeConfig(serverConfig, call.body as Record<string, unknown>);
        return { ok: true };
      }
      if (call.method === 'POST' && call.url.endsWith('/api/location/reload')) {
        if (options.failReload === true) return new Response(JSON.stringify({ error: 'reload failed' }), { status: 500 });
        return { reloaded: true };
      }
      throw new Error(`模拟服务端未预期的调用：${call.method} ${call.url}`);
    });
  }

  it('happy path：读→改→校验→写（含 .bak.<ts> 快照）→reload→读回验证', async () => {
    const backupDir = newBackupDir();
    const { client, calls } = mergeableServer({ model: { primary: 'glm' }, keep: 'x' });
    const result = await writeConfigFiveStep(client, {
      patch: { model: { primary: 'deepseek' }, added: true },
      backupDir,
    });
    expect(result.ok).toBe(true);
    expect(result.experimental).toBe(true);
    expect(result.reloadOk).toBe(true);
    expect(result.appliedLeafPaths).toEqual(['model.primary', 'added']);
    // 调用序列：GET → PATCH → POST reload → GET 读回
    expect(calls.map((call) => `${call.method} ${call.url.split('4096')[1]}`)).toEqual([
      'GET /api/config',
      'PATCH /api/experimental/config',
      'POST /api/location/reload',
      'GET /api/config',
    ]);
    // PATCH 请求体 = 补丁对象
    expect(calls[1]?.body).toEqual({ model: { primary: 'deepseek' }, added: true });
    // 写前快照：内容 = 写入前配置
    expect(existsSync(result.backupPath)).toBe(true);
    expect(JSON.parse(readFileSync(result.backupPath, 'utf8'))).toEqual({ model: { primary: 'glm' }, keep: 'x' });
    expect(result.backupPath).toMatch(/opencode\.jsonc\.bak\..+\.json$/);
    expect(result.backupPath.startsWith(backupDir)).toBe(true);
  });

  it('validator 钩子通过（schema 比对挂点）', async () => {
    const { client } = mergeableServer({ a: 1 });
    const seen: Array<Record<string, unknown>> = [];
    const result = await writeConfigFiveStep(client, {
      patch: { a: 2 },
      backupDir: newBackupDir(),
      validator: (merged) => {
        seen.push(merged);
      },
    });
    expect(result.ok).toBe(true);
    expect(seen).toEqual([{ a: 2 }]);
  });

  it('validator 失败 → 第 3 步中止（未发出写请求）', async () => {
    const { client, calls } = mergeableServer({ a: 1 });
    await expect(
      writeConfigFiveStep(client, {
        patch: { a: 2 },
        backupDir: newBackupDir(),
        validator: () => {
          throw new Error('schema 比对不通过');
        },
      }),
    ).rejects.toThrow('schema 比对不通过');
    // 只发生第 1 步读，写/reload 未发生
    expect(calls.map((call) => call.method)).toEqual(['GET']);
  });

  it('PATCH 失败 → ConfigWriteError(step=write) + 回滚提示（含备份路径）', async () => {
    const backupDir = newBackupDir();
    const { client } = mergeableServer({ a: 1 }, { failPatch: true });
    try {
      await writeConfigFiveStep(client, { patch: { a: 2 }, backupDir });
      throw new Error('预期抛出 ConfigWriteError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigWriteError);
      const error = err as ConfigWriteError;
      expect(error.step).toBe('write');
      expect(error.backupPath).not.toBeNull();
      expect(error.message).toContain('备份核对');
    }
  });

  it('reload 失败 → ConfigWriteError(step=reload)，写已提交提示未生效', async () => {
    const { client } = mergeableServer({ a: 1 }, { failReload: true });
    try {
      await writeConfigFiveStep(client, { patch: { a: 2 }, backupDir: newBackupDir() });
      throw new Error('预期抛出 ConfigWriteError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigWriteError);
      expect((err as ConfigWriteError).step).toBe('reload');
      expect((err as ConfigWriteError).message).toContain('未热生效');
    }
  });

  it('读回验证不符 → ConfigWriteError(step=readBack)（服务端解释偏差当场暴露）', async () => {
    const { client } = captureClient((call) => {
      if (call.method === 'GET') return { a: 1 };
      if (call.method === 'PATCH') return { ok: true };
      if (call.method === 'POST') return { reloaded: true };
      throw new Error('unexpected');
    });
    try {
      await writeConfigFiveStep(client, { patch: { a: 2 }, backupDir: newBackupDir() });
      throw new Error('预期抛出 ConfigWriteError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigWriteError);
      const error = err as ConfigWriteError;
      expect(error.step).toBe('readBack');
      expect(error.message).toContain('a');
      expect(error.message).toContain('期望');
    }
  });

  it('backupDir 为空 → 拒绝写前无备份（硬约束 01 §2.7）', async () => {
    const { client } = mergeableServer({ a: 1 });
    await expect(writeConfigFiveStep(client, { patch: { a: 2 }, backupDir: '' })).rejects.toThrow('备份');
  });

  it('patch 为空 → 拒绝空跑五步流程', async () => {
    const { client, calls } = mergeableServer({ a: 1 });
    await expect(writeConfigFiveStep(client, { patch: {}, backupDir: newBackupDir() })).rejects.toThrow(ConfigWriteError);
    expect(calls).toHaveLength(0);
  });
});
