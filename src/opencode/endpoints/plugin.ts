/**
 * opencode/endpoints/plugin.ts — 插件域薄封装（能力清单 §4）。
 *
 * 任务书 P0-P2 覆盖：list / check / update。
 * 插件移除（CLI plugin remove）为破坏性操作：先列清单→确认→执行（01 §2.3），
 * 且 remove/update 后必须 verifyOpencodeBin 校验符号链接（坑防御 #2，tools 层编排）。
 */

import type { OpencodeClient } from '../client.js';
import { asNamedRecordList } from './shared.js';

export interface PluginRecord {
  /** 插件名 */
  name: string;
  /** 原始记录（version/enabled/加载状态等字段形状未实锤，原样透传） */
  raw: Record<string, unknown>;
}

/** GET /api/plugin — 插件清单（含加载状态） */
export async function listPlugins(client: OpencodeClient): Promise<PluginRecord[]> {
  const items = asNamedRecordList(await client.get('/api/plugin'), 'GET /api/plugin', ['name', 'id', 'plugin']);
  return items.map((item) => ({ name: item.name, raw: item.raw }));
}

/** POST /api/plugin/check — 更新检查（可挂定时任务，有新版→微信通知，01 §2.3） */
export function checkPluginUpdates(client: OpencodeClient): Promise<unknown> {
  return client.post('/api/plugin/check');
}

/**
 * POST /api/plugin/update — 插件更新（可编程升级）。
 * ⚠️ npm 同名 bin 坑（坑防御 #2）：update 后必须跑 pitfalls.verifyOpencodeBin
 * 校验 `which opencode` 与 `opencode --version`，符号链接被连带卸载即告警。
 */
export function updatePlugins(client: OpencodeClient, input?: { plugins?: string[] }): Promise<unknown> {
  const body: Record<string, unknown> = {};
  if (input?.plugins !== undefined) body['plugins'] = input.plugins;
  return client.post('/api/plugin/update', body);
}
