/**
 * tests/opencode/client.test.ts — serve HTTP 客户端离线单测（mock fetch，不访问真实 serve :4096）。
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AuthResolutionError,
  DEFAULT_SERVE_BASE_URL,
  DEFAULT_SERVE_USERNAME,
  extractPasswordFromServiceJson,
  isServeUnavailableError,
  OpencodeClient,
  resolveServeAuth,
  ServeAuthError,
  ServeResponseError,
  ServeUnavailableError,
} from '../../src/opencode/client.js';
import { jsonResponse, type CapturedCall } from '../helpers/mock-client.js';

function mockFetch(handler: (url: string, init: RequestInit) => Response): {
  fetchImpl: typeof fetch;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const rawBody = init?.body;
    const call: CapturedCall = {
      method: init?.method ?? 'GET',
      url: String(input),
      body: typeof rawBody === 'string' && rawBody !== '' ? (JSON.parse(rawBody) as unknown) : undefined,
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
    };
    calls.push(call);
    return Promise.resolve(handler(call.url, call.init));
  };
  return { fetchImpl, calls };
}

function makeClient(
  handler: (url: string, init: RequestInit) => Response,
  overrides: ConstructorParameters<typeof OpencodeClient>[0] = {},
): { client: OpencodeClient; calls: CapturedCall[] } {
  const { fetchImpl, calls } = mockFetch(handler);
  const client = new OpencodeClient({ password: 'pw', fetchImpl, ...overrides });
  return { client, calls };
}

const BASIC_AUTH = `Basic ${Buffer.from('opencode:pw').toString('base64')}`;

describe('opencode/client — 请求与鉴权头', () => {
  it('默认 baseUrl :4096 + Basic Auth 头（用户名默认 opencode）', async () => {
    const { client, calls } = makeClient(() => jsonResponse({ ok: true }));
    const result = await client.get('/api/info');
    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${DEFAULT_SERVE_BASE_URL}/api/info`);
    expect(calls[0]?.headers['authorization']).toBe(BASIC_AUTH);
    expect(calls[0]?.headers['accept']).toBe('application/json');
    expect(DEFAULT_SERVE_USERNAME).toBe('opencode');
  });

  it('baseUrl 尾斜杠归一化 + 相对路径补斜杠', async () => {
    const { client, calls } = makeClient(() => jsonResponse({}), { baseUrl: 'http://127.0.0.1:4096/' });
    await client.get('api/config');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/config');
  });

  it('POST body JSON 序列化 + content-type 补齐', async () => {
    const { client, calls } = makeClient(() => jsonResponse({ id: 's1' }));
    await client.post('/api/session', { title: 't' });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toEqual({ title: 't' });
    expect(calls[0]?.headers['content-type']).toBe('application/json');
  });

  it('显式 username 注入覆盖默认', async () => {
    const { client, calls } = makeClient(() => jsonResponse({}), {
      username: 'admin',
      password: 'secret',
    });
    await client.get('/api/info');
    expect(calls[0]?.headers['authorization']).toBe(
      `Basic ${Buffer.from('admin:secret').toString('base64')}`,
    );
  });
});

describe('opencode/client — 错误分类（fail-loud，不静默吞）', () => {
  it('2xx JSON 正常解析', async () => {
    const { client } = makeClient(() => jsonResponse({ version: '2.4.5' }));
    await expect(client.get('/api/info')).resolves.toEqual({ version: '2.4.5' });
  });

  it('204/空体 → null', async () => {
    const { client } = makeClient(() => jsonResponse(null, 204));
    await expect(client.delete('/api/session/s1')).resolves.toBeNull();
  });

  it('401 → ServeAuthError 显性报错（提示凭证三级链）', async () => {
    const { client } = makeClient(() => jsonResponse({ error: 'unauthorized' }, 401));
    try {
      await client.get('/api/info');
      throw new Error('预期抛出 ServeAuthError');
    } catch (err) {
      expect(err).toBeInstanceOf(ServeAuthError);
      expect((err as ServeAuthError).status).toBe(401);
      expect((err as ServeAuthError).message).toContain('鉴权失败');
    }
  });

  it('5xx → ServeResponseError（含响应预览）', async () => {
    const { client } = makeClient(() => jsonResponse({ error: 'boom' }, 500));
    try {
      await client.get('/api/session');
      throw new Error('预期抛出 ServeResponseError');
    } catch (err) {
      expect(err).toBeInstanceOf(ServeResponseError);
      expect((err as ServeResponseError).status).toBe(500);
      expect((err as ServeResponseError).message).toContain('boom');
    }
  });

  it('404 → ServeResponseError', async () => {
    const { client } = makeClient(() => jsonResponse({}, 404));
    await expect(client.get('/api/session/nope')).rejects.toBeInstanceOf(ServeResponseError);
  });

  it('2xx 非 JSON（SPA HTML 假阳性）→ ServeResponseError', async () => {
    const { client } = makeClient(
      () => new Response('<!DOCTYPE html><html>SPA</html>', { status: 200 }),
    );
    try {
      await client.get('/api/session');
      throw new Error('预期抛出 ServeResponseError');
    } catch (err) {
      expect(err).toBeInstanceOf(ServeResponseError);
      expect((err as ServeResponseError).message).toContain('非 JSON');
    }
  });

  it('网络异常 → ServeUnavailableError(kind=network) 且 isServeUnavailableError 命中', async () => {
    const { client } = makeClient(() => {
      throw new TypeError('fetch failed');
    });
    try {
      await client.get('/api/info');
      throw new Error('预期抛出 ServeUnavailableError');
    } catch (err) {
      expect(err).toBeInstanceOf(ServeUnavailableError);
      expect((err as ServeUnavailableError).kind).toBe('network');
      expect(isServeUnavailableError(err)).toBe(true);
    }
  });

  it('超时 → ServeUnavailableError(kind=timeout)（AbortController 生效）', async () => {
    const hanging: typeof fetch = (input, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
        void input;
      });
    const client = new OpencodeClient({ password: 'pw', fetchImpl: hanging, timeoutMs: 30 });
    try {
      await client.get('/api/info');
      throw new Error('预期抛出 ServeUnavailableError');
    } catch (err) {
      expect(err).toBeInstanceOf(ServeUnavailableError);
      expect((err as ServeUnavailableError).kind).toBe('timeout');
      expect((err as ServeUnavailableError).message).toContain('30ms');
    }
  });

  it('isServeUnavailableError 对 HTTP 层错误为 false（HTTP 异常≠serve 不可用）', () => {
    expect(isServeUnavailableError(new ServeAuthError(401, 'u', null, 'm'))).toBe(false);
    expect(isServeUnavailableError(new Error('x'))).toBe(false);
  });

  it('非 Error 异常原样上抛（不吞）', async () => {
    const { client } = makeClient(() => {
      throw 'boom-string';
    });
    await expect(client.get('/api/info')).rejects.toBe('boom-string');
  });

  it('凭证三级链失败 → 请求显性报错，不静默以空凭证继续', async () => {
    const { fetchImpl } = mockFetch(() => jsonResponse({}));
    const client = new OpencodeClient({
      fetchImpl,
      authRef: 'env:HBOC_MISSING_VAR',
      env: {},
      serviceJsonPath: '/nonexistent/hboc-test/service.json',
    });
    await expect(client.get('/api/info')).rejects.toBeInstanceOf(AuthResolutionError);
  });
});

describe('opencode/client — 凭证三级链（03 §5.1）', () => {
  it('第一级：显式注入密码', async () => {
    const auth = await resolveServeAuth({ explicitPassword: 'p1' });
    expect(auth).toEqual({ username: 'opencode', password: 'p1', source: 'explicit' });
  });

  it('第二级：env:VAR 引用解析（凭证不落明文）', async () => {
    const auth = await resolveServeAuth({ authRef: 'env:HBOC_PW', env: { HBOC_PW: 'p2' } });
    expect(auth).toEqual({ username: 'opencode', password: 'p2', source: 'env' });
  });

  it('auth 无 env: 前缀（明文语义）→ 显性拒绝', async () => {
    await expect(resolveServeAuth({ authRef: 'plaintext-pw', env: {} })).rejects.toThrow(AuthResolutionError);
    await expect(resolveServeAuth({ authRef: 'plaintext-pw', env: {} })).rejects.toThrow('env:VAR');
  });

  it('第三级：service.json 兜底（tmp 文件注入）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hboc-auth-'));
    const path = join(dir, 'service.json');
    writeFileSync(path, JSON.stringify({ server: { password: 'p3' } }));
    const auth = await resolveServeAuth({
      authRef: 'env:HBOC_MISSING',
      env: {},
      serviceJsonPath: path,
    });
    expect(auth).toEqual({ username: 'opencode', password: 'p3', source: 'service-json' });
  });

  it('三级链全空 → AuthResolutionError（消息含三级链明细）', async () => {
    try {
      await resolveServeAuth({
        authRef: 'env:HBOC_MISSING',
        env: {},
        serviceJsonPath: '/nonexistent/hboc/service.json',
      });
      throw new Error('预期抛出 AuthResolutionError');
    } catch (err) {
      expect(err).toBeInstanceOf(AuthResolutionError);
      expect((err as AuthResolutionError).message).toContain('HBOC_MISSING');
      expect((err as AuthResolutionError).message).toContain('service.json');
    }
  });

  it('extractPasswordFromServiceJson 容错形态（顶层/auth/server/serve 嵌套 + token）', () => {
    expect(extractPasswordFromServiceJson({ password: 'a' })).toBe('a');
    expect(extractPasswordFromServiceJson({ auth: { password: 'b' } })).toBe('b');
    expect(extractPasswordFromServiceJson({ server: { password: 'c' } })).toBe('c');
    expect(extractPasswordFromServiceJson({ token: 'd' })).toBe('d');
    expect(extractPasswordFromServiceJson({ unrelated: 1 })).toBeNull();
    expect(extractPasswordFromServiceJson('not-object')).toBeNull();
  });
});
