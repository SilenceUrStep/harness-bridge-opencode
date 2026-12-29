/**
 * tests/opencode/endpoints/p1-addons.test.ts — P1-1 端点补充离线单测。
 * 覆盖：model.ts（listProviders/listModels 的 name 候选键）、experimental.getUsageLimits
 * （experimental 结构化标注）、session.deleteSession/interruptSession（方法与路径）。
 */

import { describe, expect, it } from 'vitest';
import { listModels, listProviders } from '../../../src/opencode/endpoints/model.js';
import { getUsageLimits } from '../../../src/opencode/endpoints/experimental.js';
import { deleteSession, interruptSession } from '../../../src/opencode/endpoints/session.js';
import { captureClient, type CapturedClient } from '../../helpers/mock-client.js';

describe('model.ts（P1-1 新增读端点）', () => {
  it('listProviders：GET /api/provider；name 候选键 name → id', async () => {
    const captured = captureClient((call) => {
      expect(call.method).toBe('GET');
      expect(call.url).toBe('http://127.0.0.1:4096/api/provider');
      return [{ name: 'named-prov' }, { id: 'id-prov', model: true }];
    });
    const providers = await listProviders(captured.client);
    expect(providers.map((p) => p.name)).toEqual(['named-prov', 'id-prov']);
    expect(providers[1]?.raw).toEqual({ id: 'id-prov', model: true });
  });

  it('listModels：GET /api/model；name 候选键 id → name（provider/model 形态）', async () => {
    const captured = captureClient(() => [{ id: 'tencenttokenplan/glm-5.3-flash' }, { name: 'bare-name' }]);
    const models = await listModels(captured.client);
    expect(models.map((m) => m.name)).toEqual(['tencenttokenplan/glm-5.3-flash', 'bare-name']);
  });

  it('清单形状不符 → 显性报错（非对象/非数组 fail-loud）', async () => {
    const captured = captureClient(() => ({ not: 'a list' }));
    await expect(listModels(captured.client)).rejects.toThrow();
  });
});

describe('experimental.getUsageLimits（P1-1 用量额度观测）', () => {
  it('GET /api/experimental/usage/limits；返回 experimental 结构化标注', async () => {
    const captured = captureClient((call) => {
      expect(call.url).toBe('http://127.0.0.1:4096/api/experimental/usage/limits');
      return { quota: { used: 3, limit: 100 } };
    });
    const usage = await getUsageLimits(captured.client);
    expect(usage.experimental).toBe(true);
    expect(usage.endpoint).toBe('GET /api/experimental/usage/limits');
    expect(usage.data).toEqual({ quota: { used: 3, limit: 100 } });
    expect(usage.note).toContain('experimental');
  });
});

describe('session.ts P1-1 补充端点', () => {
  it('deleteSession：DELETE /api/session/{id}', async () => {
    const captured = captureClient((call) => {
      expect(call.method).toBe('DELETE');
      expect(call.url).toBe('http://127.0.0.1:4096/api/session/s9');
      return { ok: true };
    });
    await expect(deleteSession(captured.client, 's9')).resolves.toEqual({ ok: true });
  });

  it('interruptSession：POST /api/session/{id}/interrupt', async () => {
    const captured = captureClient((call) => {
      expect(call.method).toBe('POST');
      expect(call.url).toBe('http://127.0.0.1:4096/api/session/s1/interrupt');
      return { ok: true };
    });
    await expect(interruptSession(captured.client, 's1')).resolves.toEqual({ ok: true });
  });
});
