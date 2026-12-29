/**
 * tests/tools/oc-model.test.ts — oc_model 离线单测（mock OpencodeClient 经 captureClient）。
 * 覆盖：读直通（list + usage experimental 标注）、写默认 required（pendingConfirm + 落卡）、
 * token 二次执行（五步写 mock：GET config → PATCH → reload → GET config 读回）、缺参显性报错。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ocModelExecute, OC_MODEL_TOOL_NAME } from '../../src/tools/oc-model.js';
import { captureClient, type CapturedClient } from '../helpers/mock-client.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';

let env: TestRuntime;
let captured: CapturedClient;
let clock: number;

beforeEach(() => {
  clock = 1_760_000_000_000;
  captured = captureClient(() => ({}));
  env = makeTestRuntime({
    now: () => clock,
    mgmtDeps: { clientFactory: () => captured.client },
  });
});
afterEach(() => {
  env.ledger.close();
});

/** 五步写 mock：读(config) → patch → reload → 读回（返回合并后期望值） */
function mockFiveStepWrite(initialConfig: Record<string, unknown>): void {
  let current: Record<string, unknown> = { ...initialConfig };
  captured = captureClient((call) => {
    if (call.method === 'GET' && call.url.endsWith('/api/config')) return current;
    if (call.method === 'PATCH' && call.url.endsWith('/api/experimental/config')) {
      current = { ...current, ...(call.body as Record<string, unknown>) };
      return { ok: true };
    }
    if (call.method === 'POST' && call.url.endsWith('/api/location/reload')) return { reloaded: true };
    if (call.method === 'GET' && call.url.endsWith('/api/provider')) return [{ name: 'tencenttokenplan' }];
    if (call.method === 'GET' && call.url.endsWith('/api/model')) return [{ id: 'tencenttokenplan/glm-5.3-flash' }];
    if (call.method === 'GET' && call.url.endsWith('/api/experimental/usage/limits')) return { quota: 100 };
    return {};
  });
}

describe('oc_model 读直通（action:list 默认）', () => {
  it('清单：provider/model/默认模型一次返回，无写请求、无台账卡', async () => {
    mockFiveStepWrite({ model: 'tencenttokenplan/glm-5.3-flash' });
    const result = await ocModelExecute(env.deps, {}, {});
    if (!('providers' in result)) throw new Error('应为 list 结果');
    expect(result.providers.map((p) => p.name)).toEqual(['tencenttokenplan']);
    expect(result.models.map((m) => m.name)).toEqual(['tencenttokenplan/glm-5.3-flash']);
    expect(result.defaultModel.model).toBe('tencenttokenplan/glm-5.3-flash');
    expect(result.usage).toBeUndefined();
    // 读直通：零台账写
    expect(env.ledger.listTasks({}).length).toBe(0);
    expect(captured.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('usage:true 附带用量额度（experimental 标注）', async () => {
    mockFiveStepWrite({});
    const result = await ocModelExecute(env.deps, { usage: true }, {});
    if (!('usage' in result) || result.usage === undefined) throw new Error('应含 usage');
    expect(result.usage.experimental).toBe(true);
    expect(result.usage.endpoint).toBe('GET /api/experimental/usage/limits');
  });

  it('默认模型读取失败不阻断清单（notes 显性留痕）', async () => {
    captured = captureClient((call) => {
      if (call.url.endsWith('/api/config')) return new Response('denied', { status: 403 });
      if (call.url.endsWith('/api/provider')) return [{ name: 'p1' }];
      if (call.url.endsWith('/api/model')) return [{ id: 'p1/m1' }];
      return {};
    });
    const result = await ocModelExecute(env.deps, {}, {});
    if (!('providers' in result)) throw new Error('应为 list 结果');
    expect(result.defaultModel.model).toBeNull();
    expect(result.notes.join('\n')).toContain('默认模型读取失败');
  });
});

describe('oc_model 写档 switch-default（确认闸门）', () => {
  it('首次调用（confirm 缺省）→ pendingConfirm + 落 mgmt pending 卡，不执行写', async () => {
    mockFiveStepWrite({ model: 'old/model' });
    const result = await ocModelExecute(env.deps, { action: 'switch-default', model: 'p/new-model' }, {});
    if (!('pendingConfirm' in result) || result.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    expect(result.pendingConfirm.action).toContain('p/new-model');
    expect(result.pendingConfirm.affects.join(' ')).toContain('old/model');
    expect(captured.calls.every((call) => call.method !== 'PATCH')).toBe(true);
    const card = env.ledger.getTask(result.cardId);
    expect(card?.status).toBe('pending-confirm');
    expect(card?.source).toBe('mgmt');
    expect(card?.tag).toBe('mgmt:model');
  });

  it("confirm:'auto'（非破坏性，无 token）→ 直通执行五步写 + 卡 success", async () => {
    mockFiveStepWrite({ model: 'old/model' });
    const result = await ocModelExecute(env.deps, { action: 'switch-default', model: 'p/new-model', confirm: 'auto' }, {});
    if (!('confirmed' in result) || result.confirmed !== true) throw new Error('应为 executed 结果');
    expect(result.switchedTo).toBe('p/new-model');
    expect(result.experimental).toBe(true);
    expect(result.backupPath).toContain('.bak.');
    const patchCall = captured.calls.find((call) => call.method === 'PATCH');
    expect(patchCall?.url).toContain('/api/experimental/config');
    expect(patchCall?.body).toEqual({ model: 'p/new-model' });
    expect(captured.calls.some((call) => call.method === 'POST' && call.url.endsWith('/api/location/reload'))).toBe(true);
    const card = env.ledger.getTask(result.cardId);
    expect(card?.status).toBe('success');
    expect(card?.tag).toBe('mgmt:model');
    expect(env.ledger.listEvents(result.cardId).some((e) => e.kind === 'result')).toBe(true);
  });

  it('token 二次调用执行（默认 required 两段式闭环）', async () => {
    mockFiveStepWrite({});
    const first = await ocModelExecute(env.deps, { action: 'switch-default', model: 'p/new-model' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    const second = await ocModelExecute(
      env.deps,
      { action: 'switch-default', model: 'p/new-model', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 二次调用应执行');
    expect(env.ledger.getTask(first.cardId)?.status).toBe('success');
  });

  it('五步写失败（读回不符）→ 卡 failed + 回滚提示（fail-loud）', async () => {
    // PATCH 后读回仍返回旧值 → readBack 校验失败
    captured = captureClient((call) => {
      if (call.method === 'GET' && call.url.endsWith('/api/config')) return { model: 'old/model' };
      if (call.method === 'PATCH') return { ok: true };
      if (call.method === 'POST') return { reloaded: true };
      return {};
    });
    const result = await ocModelExecute(env.deps, { action: 'switch-default', model: 'p/new-model', confirm: 'auto' }, {});
    if (!('error' in result) || typeof result.error !== 'string') throw new Error('应为显性失败');
    expect(result.error).toContain('读回');
    const pendingCard = env.ledger.listTasks({ status: 'failed', source: 'mgmt' });
    expect(pendingCard.length).toBe(1);
    expect(pendingCard[0]?.meta?.['action']).toContain('切换默认模型');
  });

  it('缺 model 参数显性报错；未知 action 值由 typebox 在宿主侧拦截', async () => {
    const missing = await ocModelExecute(env.deps, { action: 'switch-default' }, {});
    expect('error' in missing && missing.error).toContain('model 参数');
  });
});

describe('oc_model 门禁元数据', () => {
  it('工具名 = oc_model', () => {
    expect(OC_MODEL_TOOL_NAME).toBe('oc_model');
  });
});
