/**
 * opencode/client.ts — opencode serve HTTP 主通道客户端（02 §2 opencode/ 层职责）。
 *
 * 设计要点（03 §3.1 / §5.1）：
 * - baseUrl / Basic Auth（用户名+密码）可注入，凭证来自 config schema 的
 *   opencode.serveUrl / opencode.auth（env: 引用，不落明文）
 * - 凭证读取三级链（03 §5.1，审计 P1-1）：显式注入 → env:VAR →
 *   ~/.config/opencode/service.json 兜底 → 仍取不到显性报错
 *   （密码注入在 serve 的 LaunchAgent plist，网关进程 env 取不到是常态）
 * - fetch 封装带超时（AbortController）；401/5xx/网络异常/超时显性报错，不静默吞（03 §6.3 fail-loud）
 * - 「serve 不可用」判定：网络异常/超时 → ServeUnavailableError，
 *   供 HTTP→CLI→显性报错 的有序降级判定（03 §6.3）
 * - 非 JSON 的 2xx 响应显性报错：GET /session 返回 SPA HTML 的假阳性教训（03 §3.1）
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_SERVE_BASE_URL = 'http://127.0.0.1:4096';
/** Basic Auth 用户名默认值（可注入覆盖） */
export const DEFAULT_SERVE_USERNAME = 'opencode';
/** HTTP 请求默认超时（本地 serve；CLI 兜底通道的超时另见 cli.ts 的 120s 口径） */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/** service.json 兜底路径（03 §5.1 三级链第二级） */
export const DEFAULT_SERVICE_JSON_PATH = '.config/opencode/service.json';

// ---------------------------------------------------------------------------
// 错误分类（fail-loud，不静默吞）
// ---------------------------------------------------------------------------

export type ServeUnavailableKind = 'network' | 'timeout';

/** serve 不可用：网络异常 / 超时 —— 降级判定的唯一触发类（03 §6.3 降级有序） */
export class ServeUnavailableError extends Error {
  readonly kind: ServeUnavailableKind;
  readonly url: string;

  constructor(kind: ServeUnavailableKind, url: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ServeUnavailableError';
    this.kind = kind;
    this.url = url;
  }
}

/** serve HTTP 层错误（非 2xx / 非 JSON 响应）的公共基类 */
export class ServeHttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly bodyPreview: string | null;

  constructor(status: number, url: string, bodyPreview: string | null, message: string) {
    super(message);
    this.name = 'ServeHttpError';
    this.status = status;
    this.url = url;
    this.bodyPreview = bodyPreview;
  }
}

/** 401/403 鉴权失败：显性报错（检查三级链凭证与 Basic Auth 用户名） */
export class ServeAuthError extends ServeHttpError {
  constructor(status: number, url: string, bodyPreview: string | null, message: string) {
    super(status, url, bodyPreview, message);
    this.name = 'ServeAuthError';
  }
}

/** 其它非 2xx（404/5xx/…）与非 JSON 2xx 响应 */
export class ServeResponseError extends ServeHttpError {
  constructor(status: number, url: string, bodyPreview: string | null, message: string) {
    super(status, url, bodyPreview, message);
    this.name = 'ServeResponseError';
  }
}

/** 「serve 不可用」判定函数（供降级判定；03 §3.1 通道选择） */
export function isServeUnavailableError(err: unknown): boolean {
  return err instanceof ServeUnavailableError;
}

// ---------------------------------------------------------------------------
// 凭证三级链（03 §5.1：显式注入 → env:VAR → service.json → 显性报错）
// ---------------------------------------------------------------------------

export interface ServeAuth {
  username: string;
  password: string;
  source: 'explicit' | 'env' | 'service-json';
}

export class AuthResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthResolutionError';
  }
}

const ENV_REF_PATTERN = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;

/** 从 service.json 容错提取密码字段（形态未知：password / auth/server/serve 嵌套均试） */
export function extractPasswordFromServiceJson(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const candidates: unknown[] = [
    record['password'],
    record['token'],
    (record['auth'] as Record<string, unknown> | undefined)?.['password'],
    (record['server'] as Record<string, unknown> | undefined)?.['password'],
    (record['serve'] as Record<string, unknown> | undefined)?.['password'],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return null;
}

export interface ResolveServeAuthOptions {
  /** 显式密码（宿主已解析 / 测试注入）；优先级最高 */
  explicitPassword?: string;
  /** config opencode.auth 值，仅支持 `env:VAR` 引用（凭证不落明文） */
  authRef?: string;
  username?: string;
  env?: Record<string, string | undefined>;
  home?: string;
  serviceJsonPath?: string;
  readFileImpl?: (path: string) => Promise<string>;
}

/**
 * serve 凭证三级链解析（03 §5.1）。
 * 任一级命中即返回；全部落空 → AuthResolutionError 显性报错，绝不静默返回空凭证。
 */
export async function resolveServeAuth(options: ResolveServeAuthOptions = {}): Promise<ServeAuth> {
  const username = options.username ?? DEFAULT_SERVE_USERNAME;
  const readImpl = options.readFileImpl ?? (async (path: string) => await readFile(path, 'utf8'));

  // 第一级：显式注入
  if (options.explicitPassword !== undefined && options.explicitPassword !== '') {
    return { username, password: options.explicitPassword, source: 'explicit' };
  }

  let envDetail = '未配置 authRef';
  let serviceJsonDetail = '未尝试（无 authRef）';

  if (options.authRef !== undefined && options.authRef !== '') {
    const match = ENV_REF_PATTERN.exec(options.authRef);
    if (match === null) {
      throw new AuthResolutionError(
        `opencode.auth 仅支持 "env:VAR" 前缀引用（凭证不落配置明文，03 §5.1），收到 "${options.authRef}"`,
      );
    }
    const varName = match[1] as string;
    const env = options.env ?? process.env;
    const value = env[varName];
    if (value !== undefined && value !== '') {
      return { username, password: value, source: 'env' };
    }
    envDetail = `环境变量 ${varName} 未定义`;
  }

  // 第二级：service.json 兜底
  const home = options.home ?? homedir();
  const explicitPath = options.serviceJsonPath;
  const serviceJsonPath =
    explicitPath ?? join(home, ...DEFAULT_SERVICE_JSON_PATH.split('/'));
  try {
    const content = await readImpl(serviceJsonPath);
    const parsed: unknown = JSON.parse(content);
    const password = extractPasswordFromServiceJson(parsed);
    if (password !== null) {
      return { username, password, source: 'service-json' };
    }
    serviceJsonDetail = `${serviceJsonPath} 已读取但未找到 password 字段`;
  } catch (err) {
    serviceJsonDetail = `${serviceJsonPath} 读取/解析失败（${err instanceof Error ? err.message : String(err)}）`;
  }

  throw new AuthResolutionError(
    `serve 凭证三级链全部落空：显式注入未提供；${envDetail}；service.json 兜底失败（${serviceJsonDetail}）——` +
      '按 03 §5.1 显性报错，拒绝以空凭证继续',
  );
}

// ---------------------------------------------------------------------------
// HTTP 客户端
// ---------------------------------------------------------------------------

export interface OpencodeRequestInit {
  method?: string;
  /** 任意 JSON 可序列化 body（自动 JSON.stringify + content-type） */
  body?: unknown;
  headers?: Record<string, string>;
  /** 单次请求覆盖默认超时 */
  timeoutMs?: number;
}

export interface OpencodeClientOptions {
  /** serve 地址（config opencode.serveUrl）；默认 http://127.0.0.1:4096 */
  baseUrl?: string;
  /** Basic Auth 用户名（默认 opencode） */
  username?: string;
  /** 显式密码（测试注入/宿主已解析）；优先于 authRef */
  password?: string;
  /** config opencode.auth 值（env: 引用） */
  authRef?: string;
  timeoutMs?: number;
  /** 注入 fetch（单测离线：mock fetch，不访问真实 serve :4096） */
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  home?: string;
  serviceJsonPath?: string;
}

export class OpencodeClient {
  /** 归一化后的 baseUrl（去尾部斜杠） */
  readonly baseUrl: string;
  readonly username: string;
  readonly timeoutMs: number;
  readonly #fetchImpl: typeof fetch;
  readonly #authOptions: ResolveServeAuthOptions;
  #authPromise: Promise<ServeAuth> | null = null;

  constructor(options: OpencodeClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_SERVE_BASE_URL).replace(/\/+$/, '');
    this.username = options.username ?? DEFAULT_SERVE_USERNAME;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#authOptions = {
      explicitPassword: options.password,
      authRef: options.authRef,
      username: this.username,
      env: options.env,
      home: options.home,
      serviceJsonPath: options.serviceJsonPath,
    };
  }

  /** 凭证懒解析 + 记忆化；解析失败即清缓存（env 修复后可重试），失败信息显性上抛 */
  #resolveAuth(): Promise<ServeAuth> {
    if (this.#authPromise === null) {
      this.#authPromise = resolveServeAuth(this.#authOptions).catch((err: unknown) => {
        this.#authPromise = null;
        throw err;
      });
    }
    return this.#authPromise;
  }

  /**
   * 统一请求入口：Basic Auth + 超时 + 错误分类。
   * 返回解析后的 JSON（空体返回 null）；非 2xx / 非 JSON / 网络异常 / 超时全部显性报错。
   */
  async request(path: string, init: OpencodeRequestInit = {}): Promise<unknown> {
    if (typeof path !== 'string' || path === '') {
      throw new Error('OpencodeClient.request 需要非空路径');
    }
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = `${this.baseUrl}${normalizedPath}`;
    const auth = await this.#resolveAuth();

    const headers: Record<string, string> = {
      authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`,
      accept: 'application/json',
      ...(init.headers ?? {}),
    };
    let body: string | undefined;
    if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers['content-type'] = headers['content-type'] ?? 'application/json';
    }

    const timeoutMs = init.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await this.#fetchImpl(url, {
        method: init.method ?? 'GET',
        headers,
        body,
        signal: controller.signal,
      });
      return await readResponseBody(response, url);
    } catch (err) {
      if (err instanceof ServeHttpError) {
        throw err;
      }
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new ServeUnavailableError('timeout', url, `serve 请求超时（${timeoutMs}ms）：${url}`, err);
      }
      if (err instanceof TypeError) {
        throw new ServeUnavailableError('network', url, `serve 网络异常：${url}（${err.message}）`, err);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  get(path: string, init: OpencodeRequestInit = {}): Promise<unknown> {
    return this.request(path, { ...init, method: 'GET' });
  }

  post(path: string, requestBody?: unknown, init: OpencodeRequestInit = {}): Promise<unknown> {
    return this.request(path, { ...init, method: 'POST', body: requestBody });
  }

  put(path: string, requestBody?: unknown, init: OpencodeRequestInit = {}): Promise<unknown> {
    return this.request(path, { ...init, method: 'PUT', body: requestBody });
  }

  patch(path: string, requestBody?: unknown, init: OpencodeRequestInit = {}): Promise<unknown> {
    return this.request(path, { ...init, method: 'PATCH', body: requestBody });
  }

  delete(path: string, init: OpencodeRequestInit = {}): Promise<unknown> {
    return this.request(path, { ...init, method: 'DELETE' });
  }
}

/** 响应读取 + 错误分类（非 2xx 显性报错；非 JSON 2xx 视为假阳性显性报错） */
async function readResponseBody(response: Response, url: string): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) {
    const preview = text.length > 0 ? text.slice(0, 400) : null;
    const base = `serve HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''} → ${url}`;
    if (response.status === 401 || response.status === 403) {
      throw new ServeAuthError(
        response.status,
        url,
        preview,
        `${base}｜serve 鉴权失败：检查 opencode.auth 凭证三级链（env:/service.json）与 Basic Auth 用户名`,
      );
    }
    throw new ServeResponseError(response.status, url, preview, `${base}${preview ? `｜响应: ${preview}` : ''}`);
  }
  const trimmed = text.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new ServeResponseError(
      response.status,
      url,
      text.slice(0, 400),
      `serve 响应非 JSON（疑似 SPA HTML/代理劫持假阳性，03 §3.1 教训）：${url}`,
    );
  }
}
