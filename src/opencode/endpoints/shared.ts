/**
 * opencode/endpoints/shared.ts — 各域薄封装共用的响应归一化与 fail-loud 形状守卫。
 *
 * 原则：opencode OpenAPI 的响应形状以 2026-12-25 实拉清单（opencode-capability-inventory.md）
 * 为准，部分端点仅知路径未实锤字段——归一化失败即显性报错（EndpointShapeError），
 * 绝不静默吞掉形状漂移（03 §6.3 fail-loud）。
 */

/** 带字符串 id 的记录（会话/项目等） */
export interface IdentifiedRecord extends Record<string, unknown> {
  id: string;
}

/** 带字符串名的记录（agent/command/skill/plugin/mcp 等） */
export interface NamedRecord {
  name: string;
  raw: Record<string, unknown>;
}

export class EndpointShapeError extends Error {
  readonly endpoint: string;
  readonly receivedPreview: string;

  constructor(endpoint: string, received: unknown, message?: string) {
    super(message ?? `端点响应形状不符预期：${endpoint}｜收到: ${preview(received)}`);
    this.name = 'EndpointShapeError';
    this.endpoint = endpoint;
    this.receivedPreview = preview(received);
  }
}

/** 路径段参数：非空校验 + encodeURIComponent（id/名称含特殊字符不破坏 URL） */
export function encodePathSegment(value: string, endpoint = '(unknown)'): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new EndpointShapeError(endpoint, value, `${endpoint} 路径段参数为空`);
  }
  return encodeURIComponent(value);
}

export function asRecord(raw: unknown, endpoint: string): Record<string, unknown> {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  throw new EndpointShapeError(endpoint, raw);
}

/** 数组响应归一化：容忍 {data|items|list|sessions|…:[…]} 包裹形态 */
export function asArray(raw: unknown, endpoint: string): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    for (const key of ['data', 'items', 'list', 'sessions', 'servers', 'plugins', 'agents', 'commands', 'skills', 'projects', 'credentials']) {
      const candidate = record[key];
      if (Array.isArray(candidate)) return candidate;
    }
  }
  throw new EndpointShapeError(endpoint, raw);
}

/** 校验每项是带字符串 id 的对象（缺 id 即显性报错） */
export function asIdentifiedList(raw: unknown, endpoint: string): IdentifiedRecord[] {
  const arr = asArray(raw, endpoint);
  return arr.map((item, index) => asIdentifiedRecord(item, `${endpoint}[${index}]`));
}

export function asIdentifiedRecord(raw: unknown, endpoint: string): IdentifiedRecord {
  const record = asRecord(raw, endpoint);
  const id = record['id'];
  if (typeof id !== 'string' || id === '') {
    throw new EndpointShapeError(endpoint, raw, `${endpoint} 缺少字符串 id 字段`);
  }
  return record as IdentifiedRecord;
}

/**
 * 「带名字的清单」归一化：数组形态按 nameKeys 依次取名；对象字典形态（{名称: {...}}）以键为名。
 * 找不到名字即显性报错——名字是管理域操作（详情/启停/切换）的必要定位键。
 */
export function asNamedRecordList(raw: unknown, endpoint: string, nameKeys: readonly string[] = ['name', 'id']): NamedRecord[] {
  if (!Array.isArray(raw) && raw !== null && typeof raw === 'object') {
    const dict = raw as Record<string, unknown>;
    const keys = Object.keys(dict);
    if (keys.length > 0 && keys.every((key) => dict[key] === null || typeof dict[key] === 'object')) {
      return keys.map((key) => {
        const value = dict[key];
        const record = value === null ? {} : asRecord(value, `${endpoint}.${key}`);
        return { name: key, raw: record };
      });
    }
  }
  const arr = asArray(raw, endpoint);
  return arr.map((item, index) => {
    const record = asRecord(item, `${endpoint}[${index}]`);
    for (const key of nameKeys) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate !== '') {
        return { name: candidate, raw: record };
      }
    }
    throw new EndpointShapeError(endpoint, item, `${endpoint}[${index}] 在 ${nameKeys.join('/')} 中找不到名字`);
  });
}

function preview(received: unknown): string {
  let text: string;
  try {
    text = typeof received === 'string' ? received : JSON.stringify(received) ?? String(received);
  } catch {
    text = String(received);
  }
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
