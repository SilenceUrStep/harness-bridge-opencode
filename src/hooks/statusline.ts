/**
 * hooks/statusline.ts — message_sending 出站状态行钩子（01 §1.3；P0-3 任务书 §2）。
 *
 * - 发送前拦截可修改消息内容：末尾追加「后台任务」状态行（message_sent 是发送后
 *   void 钩子无修改能力，不可用——审计 P0-1 实锤）
 * - 数据源 = 台账 running + taskboard.md「进行中」段，去重后输出
 * - 消息已含 `[harness-bridge` 前缀状态行则跳过（手写状态行不重复）
 * - 超 5 条折叠；MEDIA 指令行前插入（保证 MEDIA 指令仍在独立末行）
 * - 生成异常静默跳过（fail-open，不阻断发送）
 *
 * 依赖规则：hooks/ 只依赖 core/ 与本目录（台账经 core/ledger；taskboard 解析本目录内实现）。
 */

import { existsSync, readFileSync } from 'node:fs';
import type { Ledger } from '../core/ledger.js';
import type { TaskRecord } from '../core/types.js';

export const STATUS_LINE_PREFIX = '[harness-bridge-opencode]';
/** 默认折叠阈值（任务书：超 5 条折叠） */
export const STATUS_LINE_MAX_ITEMS = 5;
/** 台账一次最多取的 running 记录数（防大台账刷屏） */
const LEDGER_RUNNING_LIMIT = 50;
const NO_REPLY_RE = /^\s*NO_REPLY\s*$/;
/** MEDIA 指令行（出站媒体附件指令，状态行必须插在它之前） */
const MEDIA_LINE_RE = /^MEDIA:.*$/m;

export interface StatusLineItem {
  /** 展示名（标签·任务摘要 / taskboard 原文） */
  name: string;
  status: string;
  /** 已耗时（'<1m' / '3m' / '1h20m'；无起点为 ''） */
  elapsed: string;
}

export interface StatusLineDeps {
  ledger: () => Ledger;
  /** taskboard.md 路径（可选；缺省 = 只用台账单源） */
  taskboardFile?: string | null;
  /** 折叠阈值（默认 5） */
  maxItems?: number;
  now?: () => number;
  /** 文件读取注入（默认 readFileSync；离线单测可替换） */
  readFile?: (path: string) => string;
  /** 文件存在性注入（默认 existsSync） */
  fileExists?: (path: string) => boolean;
}

export type MessageSendingHookHandler = (
  event: { content?: unknown },
  ctx: unknown,
) => Promise<{ content: string } | undefined>;

// ---------------------------------------------------------------------------
// taskboard.md「进行中」段解析（防御性：段缺失/空段/格式漂移均返回空数组）
// ---------------------------------------------------------------------------

/** 进行中段标题：`## 🔄 进行中` / `### In-Progress` 等变体（英文大小写不敏感） */
const RUNNING_SECTION_RE = /^#{1,6}\s*(?:.*(?:进行中|in-progress).*)\s*$/i;
const ANY_HEADING_RE = /^#{1,6}\s+/;

/**
 * 解析 taskboard.md 的「进行中」段：段内 `- ` 列表项文本（剥离标记与尾注）。
 * 标题匹配进行中关键字；下个任意标题即段结束。
 */
export function parseTaskboardRunning(text: string): string[] {
  const entries: string[] = [];
  let inSection = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    if (ANY_HEADING_RE.test(line)) {
      if (inSection) break; // 段结束
      inSection = RUNNING_SECTION_RE.test(line);
      continue;
    }
    if (!inSection) continue;
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
      const item = trimmed.slice(2).trim();
      if (item !== '') entries.push(item);
    }
  }
  return entries;
}

/** 展示名截断（单行 + 截断加省略号） */
function snippet(text: string, maxLen: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

function formatItemLine(item: StatusLineItem): string {
  const detail = item.elapsed !== '' ? `${item.status} · ${item.elapsed}` : item.status;
  return `- ${item.name}（${detail}）`;
}

/** 超阈值折叠的状态行文本（0 条返回 null = 不追加） */
export function buildStatusBlock(items: readonly StatusLineItem[], maxItems: number): string | null {
  if (items.length === 0) return null;
  const folded = items.length > maxItems;
  const shown = folded ? items.slice(0, maxItems) : items;
  const lines: string[] = [`${STATUS_LINE_PREFIX} 当前后台任务 ${items.length} 个：`];
  for (const item of shown) lines.push(formatItemLine(item));
  if (folded) lines.push(`- …等共 ${items.length} 个（已折叠）`);
  return lines.join('\n');
}

/**
 * 状态行块追加位置：MEDIA 指令行前插入（保证 MEDIA 指令仍在独立末行），
 * 否则追加在消息末尾。内容未变化返回原串。
 */
export function appendStatusBlock(content: string, block: string): string {
  if (block === null || block === '') return content;
  const mediaMatch = content.match(MEDIA_LINE_RE);
  if (mediaMatch !== null && mediaMatch.index !== undefined) {
    const before = content.slice(0, mediaMatch.index).replace(/\n+$/, '');
    const rest = content.slice(mediaMatch.index);
    return before !== '' ? `${before}\n${block}\n\n${rest}` : `${block}\n\n${rest}`;
  }
  return `${content.replace(/\s+$/, '')}\n${block}`;
}

/** 已含本插件状态行（`[harness-bridge` 前缀）检测——手写状态行不重复 */
export function hasStatusLine(content: string): boolean {
  return content.includes('[harness-bridge');
}

/** 台账 running → 状态行条目 */
export function ledgerRunningItems(records: readonly TaskRecord[], now: number): StatusLineItem[] {
  return records.map((rec) => ({
    name: snippet(`${rec.tag ?? 'notag'}·${rec.title ?? '(无任务书摘要)'}`, 60),
    status: rec.status,
    elapsed: rec.startedAt !== null ? formatElapsedMs(now - rec.startedAt) : '',
  }));
}

export function formatElapsedMs(ms: number): string {
  const safe = Math.max(0, ms);
  const minutes = Math.floor(safe / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** 双源合并（台账 running + taskboard 进行中段，去重：条目文本归一化 + taskId 交叉） */
export function collectStatusItems(deps: {
  ledger: () => Ledger;
  taskboardFile?: string | null;
  now: () => number;
  readFile?: (path: string) => string;
  fileExists?: (path: string) => boolean;
}): StatusLineItem[] {
  const now = deps.now();
  const items: StatusLineItem[] = [];
  const seen = new Set<string>();
  const runningIds = new Set<string>();

  let records: TaskRecord[] = [];
  try {
    records = deps.ledger().listTasks({ status: 'running', limit: LEDGER_RUNNING_LIMIT });
  } catch {
    records = []; // 台账失败不阻断：继续 taskboard 单源
  }
  for (const rec of records) runningIds.add(rec.id);
  const ledgerItems = ledgerRunningItems(records, now);
  for (const item of ledgerItems) {
    const key = item.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }

  const taskboardFile = deps.taskboardFile;
  if (taskboardFile !== undefined && taskboardFile !== null && taskboardFile !== '') {
    const exists = deps.fileExists ?? existsSync;
    const read = deps.readFile ?? ((path: string) => readFileSync(path, 'utf8'));
    try {
      if (!exists(taskboardFile)) throw new Error(`taskboard 文件不存在: ${taskboardFile}`);
      const entries = parseTaskboardRunning(read(taskboardFile));
      for (const entry of entries) {
        // 去重：条目引用了台账 running 任务 id（如「[hboc_xxx]」）或文本与台账条目相同
        const refsRunningTask = [...runningIds].some((id) => entry.includes(id));
        const norm = entry.toLowerCase();
        if (refsRunningTask || seen.has(norm)) continue;
        seen.add(norm);
        items.push({ name: snippet(entry, 60), status: '进行中', elapsed: '' });
      }
    } catch {
      // taskboard 缺失/损坏：fail-open，只用台账单源
    }
  }
  return items;
}

/**
 * message_sending 钩子处理器：
 * - 空消息 / NO_REPLY / 已含状态行 → 不修改（undefined = 原样发送）
 * - 无 running 任务 → 不追加（零噪音）
 * - 任何异常 → undefined（fail-open，不阻断发送）
 */
export function createStatusLineHook(deps: StatusLineDeps): MessageSendingHookHandler {
  const maxItems = deps.maxItems ?? STATUS_LINE_MAX_ITEMS;
  const now = deps.now ?? Date.now;
  return async (event, _ctx) => {
    try {
      const content = typeof event?.content === 'string' ? event.content : '';
      if (content.trim() === '' || NO_REPLY_RE.test(content)) return undefined;
      if (hasStatusLine(content)) return undefined; // 手写状态行不重复
      const items = collectStatusItems({ ...deps, now });
      const block = buildStatusBlock(items, maxItems);
      if (block === null) return undefined;
      const next = appendStatusBlock(content, block);
      return next === content ? undefined : { content: next };
    } catch {
      return undefined; // fail-open：状态行生成异常不阻断发送
    }
  };
}
