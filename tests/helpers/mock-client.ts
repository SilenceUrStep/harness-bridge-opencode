/**
 * tests/helpers/mock-client.ts — 注入 mock fetch 的客户端工厂（离线：不访问真实 serve :4096）。
 */

import { OpencodeClient } from '../../src/opencode/client.js';

export interface CapturedCall {
  method: string;
  url: string;
  /** 请求 body（已 JSON.parse；无 body 为 undefined） */
  body: unknown;
  headers: Record<string, string>;
}

export interface CapturedClient {
  client: OpencodeClient;
  calls: CapturedCall[];
}

export type CaptureHandler = (call: CapturedCall) => unknown;

/** handler 返回值即 200 JSON 响应体；返回 Response 实例则原样使用（错误态测试用） */
export function captureClient(handler: CaptureHandler, options: ConstructorParameters<typeof OpencodeClient>[0] = {}): CapturedClient {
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
    const result = handler(call);
    if (result instanceof Response) return Promise.resolve(result);
    return Promise.resolve(
      new Response(JSON.stringify(result ?? null), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
  };
  const client = new OpencodeClient({ baseUrl: 'http://127.0.0.1:4096', password: 'pw', fetchImpl, ...options });
  return { client, calls };
}

/** 固定响应体的 JSON Response */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
