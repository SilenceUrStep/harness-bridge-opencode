/**
 * core/ledger.ts — 任务台账（SQLite，better-sqlite3 同步驱动，03 §4.2）。
 *
 * - 三表：task / task_event / message，DDL 字段以《技术设计文档》§4.2 为准
 * - PRAGMA：WAL 模式 + foreign_keys=ON + busy_timeout；构造时执行启动 checkpoint
 *   （03 §3.4 坑#7：WAL 未 checkpoint 查询漏数据；定时 checkpoint 由 lifecycle 批次顺带执行）
 * - 对外全纯同步 API；构造函数接受 db 路径（测试用临时目录）
 * - 终态结算幂等：先到先得（success/failed/timeout/lost 任一先落，后到的不同终态跳过）
 * - message 存量上限 20 条滚动（03 §4.2），appendMessage 时就地收敛
 *
 * core/ 不触达 opencode 与网络；better-sqlite3 为允许的本地存储依赖。
 */

import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import {
  isMessageKind,
  isTaskEventKind,
  isTaskSource,
  isTaskStatus,
  isTerminalTaskStatus,
  type MessageKind,
  type MessageRecord,
  type TaskEvent,
  type TaskEventKind,
  type TaskRecord,
  type TaskSource,
  type TaskStatus,
} from './types.js';

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** message 表存量上限（03 §4.2：存量上限 20 条滚动） */
export const MESSAGE_STORE_CAP = 20;

const DDL = `
CREATE TABLE IF NOT EXISTS task (
  id          TEXT PRIMARY KEY,
  tag         TEXT,
  agent       TEXT,
  cwd         TEXT,
  model       TEXT,
  title       TEXT,
  status      TEXT NOT NULL,
  source      TEXT NOT NULL,
  session_id  TEXT,
  pid         INTEGER,
  exit_code   INTEGER,
  error_text  TEXT,
  cost_tokens INTEGER,
  started_at  INTEGER,
  ended_at    INTEGER,
  duration_ms INTEGER,
  meta        TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_status ON task(status);
CREATE INDEX IF NOT EXISTS idx_task_tag ON task(tag, started_at);
CREATE TABLE IF NOT EXISTS task_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES task(id),
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT
);
CREATE INDEX IF NOT EXISTS idx_event_task ON task_event(task_id, ts);
CREATE TABLE IF NOT EXISTS message (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corr_id TEXT,
  from_agent TEXT,
  to_agent TEXT,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER,
  consumed_at INTEGER
);
`;

// ---------------------------------------------------------------------------
// 输入 / 过滤类型
// ---------------------------------------------------------------------------

export interface InsertTaskInput {
  id?: string;
  tag?: string | null;
  agent?: string | null;
  cwd?: string | null;
  model?: string | null;
  title?: string | null;
  status: TaskStatus;
  source: TaskSource;
  sessionId?: string | null;
  pid?: number | null;
  exitCode?: number | null;
  errorText?: string | null;
  costTokens?: number | null;
  /** undefined = 取当前时间；null = 显式不设 */
  startedAt?: number | null;
  endedAt?: number | null;
  /** 缺省时由 endedAt - startedAt 自动计算 */
  durationMs?: number | null;
  meta?: Record<string, unknown> | null;
}

export interface TaskFilter {
  status?: TaskStatus | readonly TaskStatus[];
  tag?: string;
  source?: TaskSource;
  agent?: string;
  /** started_at >= since */
  since?: number;
  /** started_at <= until */
  until?: number;
  limit?: number;
  offset?: number;
  /** 默认 desc（最新在前） */
  order?: 'asc' | 'desc';
}

/** 终态结算补丁：字段 undefined = 保持原值；显式 null = 清空 */
export interface TaskStatusPatch {
  endedAt?: number | null;
  exitCode?: number | null;
  errorText?: string | null;
  sessionId?: string | null;
  pid?: number | null;
  costTokens?: number | null;
  durationMs?: number | null;
  /** 浅合并进现有 meta（同键覆盖，异键保留） */
  meta?: Record<string, unknown>;
}

export interface StatusUpdateResult {
  applied: boolean;
  /** applied=false 时的原因 */
  reason?: 'missing' | 'terminal-settled';
  record: TaskRecord | null;
}

export interface AppendMessageInput {
  corrId?: string | null;
  fromAgent?: string | null;
  toAgent?: string | null;
  kind: MessageKind;
  body: Record<string, unknown>;
  createdAt?: number | null;
}

export interface TakeMessagesOptions {
  corrId?: string;
  kind?: MessageKind;
  toAgent?: string;
  /** 默认 MESSAGE_STORE_CAP */
  limit?: number;
}

// ---------------------------------------------------------------------------
// 行映射
// ---------------------------------------------------------------------------

interface TaskRow {
  id: string;
  tag: string | null;
  agent: string | null;
  cwd: string | null;
  model: string | null;
  title: string | null;
  status: string;
  source: string;
  session_id: string | null;
  pid: number | null;
  exit_code: number | null;
  error_text: string | null;
  cost_tokens: number | null;
  started_at: number | null;
  ended_at: number | null;
  duration_ms: number | null;
  meta: string | null;
}

function rowToTask(row: TaskRow): TaskRecord {
  if (!isTaskStatus(row.status)) {
    throw new LedgerError(`task ${row.id} 状态越界: ${String(row.status)}`);
  }
  if (!isTaskSource(row.source)) {
    throw new LedgerError(`task ${row.id} 来源越界: ${String(row.source)}`);
  }
  let meta: Record<string, unknown> | null = null;
  if (row.meta !== null) {
    try {
      const parsed: unknown = JSON.parse(row.meta);
      meta = isPlainObject(parsed) ? parsed : null;
    } catch {
      throw new LedgerError(`task ${row.id} meta JSON 损坏`);
    }
  }
  return {
    id: row.id,
    tag: row.tag,
    agent: row.agent,
    cwd: row.cwd,
    model: row.model,
    title: row.title,
    status: row.status,
    source: row.source,
    sessionId: row.session_id,
    pid: row.pid,
    exitCode: row.exit_code,
    errorText: row.error_text,
    costTokens: row.cost_tokens,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    meta,
  };
}

interface TaskEventRow {
  id: number;
  task_id: string;
  ts: number;
  kind: string;
  payload: string | null;
}

function rowToEvent(row: TaskEventRow): TaskEvent {
  if (!isTaskEventKind(row.kind)) {
    throw new LedgerError(`task_event ${row.id} kind 越界: ${String(row.kind)}`);
  }
  let payload: Record<string, unknown> | null = null;
  if (row.payload !== null) {
    try {
      const parsed: unknown = JSON.parse(row.payload);
      payload = isPlainObject(parsed) ? parsed : null;
    } catch {
      throw new LedgerError(`task_event ${row.id} payload JSON 损坏`);
    }
  }
  return { id: row.id, taskId: row.task_id, ts: row.ts, kind: row.kind, payload };
}

interface MessageRow {
  id: number;
  corr_id: string | null;
  from_agent: string | null;
  to_agent: string | null;
  kind: string;
  body: string;
  created_at: number | null;
  consumed_at: number | null;
}

function rowToMessage(row: MessageRow): MessageRecord {
  if (!isMessageKind(row.kind)) {
    throw new LedgerError(`message ${row.id} kind 越界: ${String(row.kind)}`);
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(row.body);
    if (!isPlainObject(parsed)) throw new Error('body 不是对象');
    body = parsed;
  } catch (err) {
    throw new LedgerError(`message ${row.id} body JSON 损坏: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    id: row.id,
    corrId: row.corr_id,
    fromAgent: row.from_agent,
    toAgent: row.to_agent,
    kind: row.kind,
    body,
    createdAt: row.created_at,
    consumedAt: row.consumed_at,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export class Ledger {
  readonly dbPath: string;
  readonly #db: Database.Database;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.#db = new Database(dbPath);
    this.#db.pragma('journal_mode = WAL');
    this.#db.pragma('foreign_keys = ON');
    this.#db.pragma('synchronous = NORMAL');
    this.#db.pragma('busy_timeout = 5000');
    this.#db.exec(DDL);
    // 启动 checkpoint：WAL 内容回写主库，防「未 checkpoint 查询漏数据」（坑#7）
    this.checkpoint();
  }

  // ---- task ----

  insertTask(input: InsertTaskInput): TaskRecord {
    if (!isTaskStatus(input.status)) {
      throw new LedgerError(`非法任务状态: ${String(input.status)}`);
    }
    if (!isTaskSource(input.source)) {
      throw new LedgerError(`非法任务来源: ${String(input.source)}`);
    }
    const id = input.id ?? newTaskId();
    const startedAt = input.startedAt === undefined ? Date.now() : input.startedAt;
    const endedAt = input.endedAt ?? null;
    const durationMs =
      endedAt !== null && startedAt !== null && input.durationMs === undefined
        ? Math.max(0, endedAt - startedAt)
        : (input.durationMs ?? null);
    try {
      this.#db
        .prepare(
          `INSERT INTO task
             (id, tag, agent, cwd, model, title, status, source, session_id, pid,
              exit_code, error_text, cost_tokens, started_at, ended_at, duration_ms, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.tag ?? null,
          input.agent ?? null,
          input.cwd ?? null,
          input.model ?? null,
          input.title ?? null,
          input.status,
          input.source,
          input.sessionId ?? null,
          input.pid ?? null,
          input.exitCode ?? null,
          input.errorText ?? null,
          input.costTokens ?? null,
          startedAt,
          endedAt,
          durationMs,
          serializeJson(input.meta),
        );
    } catch (err) {
      throw new LedgerError(`task 插入失败 (id=${id}): ${err instanceof Error ? err.message : String(err)}`);
    }
    const record = this.getTask(id);
    if (record === null) throw new LedgerError(`task 插入后回读失败 (id=${id})`);
    return record;
  }

  getTask(id: string): TaskRecord | null {
    const row = this.#db.prepare('SELECT * FROM task WHERE id = ?').get(id) as TaskRow | undefined;
    return row === undefined ? null : rowToTask(row);
  }

  listTasks(filter: TaskFilter = {}): TaskRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (filter.status !== undefined) {
      const statuses: readonly TaskStatus[] =
        typeof filter.status === 'string' ? [filter.status] : filter.status;
      if (statuses.length === 0) {
        where.push('0 = 1');
      } else {
        where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
        params.push(...statuses);
      }
    }
    if (filter.tag !== undefined) {
      where.push('tag = ?');
      params.push(filter.tag);
    }
    if (filter.source !== undefined) {
      where.push('source = ?');
      params.push(filter.source);
    }
    if (filter.agent !== undefined) {
      where.push('agent = ?');
      params.push(filter.agent);
    }
    if (filter.since !== undefined) {
      where.push('COALESCE(started_at, 0) >= ?');
      params.push(filter.since);
    }
    if (filter.until !== undefined) {
      where.push('COALESCE(started_at, 0) <= ?');
      params.push(filter.until);
    }

    const dir = filter.order === 'asc' ? 'ASC' : 'DESC';
    let sql = 'SELECT * FROM task';
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ` ORDER BY COALESCE(started_at, 0) ${dir}, id ${dir}`;
    if (filter.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(filter.limit);
      if (filter.offset !== undefined) {
        sql += ' OFFSET ?';
        params.push(filter.offset);
      }
    }

    const rows = this.#db.prepare(sql).all(...params) as TaskRow[];
    return rows.map(rowToTask);
  }

  /**
   * 状态更新 + 终态结算幂等：
   * - 任务不存在 → { applied:false, reason:'missing' }
   * - 已终态且目标状态不同 → { applied:false, reason:'terminal-settled' }（先到先得）
   * - 其余（含同终态补写细节、running↔pending-confirm 往返）→ 应用补丁
   */
  updateTaskStatus(id: string, status: TaskStatus, patch: TaskStatusPatch = {}): StatusUpdateResult {
    if (!isTaskStatus(status)) {
      throw new LedgerError(`非法任务状态: ${String(status)}`);
    }
    const current = this.getTask(id);
    if (current === null) {
      return { applied: false, reason: 'missing', record: null };
    }
    if (isTerminalTaskStatus(current.status) && status !== current.status) {
      return { applied: false, reason: 'terminal-settled', record: current };
    }

    const endedAt =
      patch.endedAt !== undefined
        ? patch.endedAt
        : isTerminalTaskStatus(status)
          ? Date.now()
          : null;
    const startedAt = current.startedAt;
    const durationMs =
      patch.durationMs !== undefined
        ? patch.durationMs
        : endedAt !== null && startedAt !== null
          ? Math.max(0, endedAt - startedAt)
          : null;
    const meta = patch.meta === undefined ? current.meta : { ...(current.meta ?? {}), ...patch.meta };

    this.#db
      .prepare(
        `UPDATE task SET
           status = ?, session_id = ?, pid = ?, exit_code = ?, error_text = ?,
           cost_tokens = ?, started_at = ?, ended_at = ?, duration_ms = ?, meta = ?
         WHERE id = ?`,
      )
      .run(
        status,
        patch.sessionId !== undefined ? patch.sessionId : current.sessionId,
        patch.pid !== undefined ? patch.pid : current.pid,
        patch.exitCode !== undefined ? patch.exitCode : current.exitCode,
        patch.errorText !== undefined ? patch.errorText : current.errorText,
        patch.costTokens !== undefined ? patch.costTokens : current.costTokens,
        startedAt,
        endedAt,
        durationMs,
        serializeJson(meta),
        id,
      );

    const updated = this.getTask(id);
    if (updated === null) throw new LedgerError(`task 状态更新后回读失败 (id=${id})`);
    return { applied: true, record: updated };
  }

  // ---- task_event ----

  appendEvent(taskId: string, kind: TaskEventKind, payload?: Record<string, unknown>, ts?: number): TaskEvent {
    if (!isTaskEventKind(kind)) {
      throw new LedgerError(`非法事件类型: ${String(kind)}`);
    }
    if (this.getTask(taskId) === null) {
      throw new LedgerError(`task ${taskId} 不存在，事件无法挂账`);
    }
    const resolvedTs = ts ?? Date.now();
    try {
      const result = this.#db
        .prepare('INSERT INTO task_event (task_id, ts, kind, payload) VALUES (?, ?, ?, ?)')
        .run(taskId, resolvedTs, kind, serializeJson(payload ?? null));
      const eventId = Number(result.lastInsertRowid);
      const row = this.#db.prepare('SELECT * FROM task_event WHERE id = ?').get(eventId) as
        | TaskEventRow
        | undefined;
      if (row === undefined) throw new LedgerError(`task_event 插入后回读失败 (id=${eventId})`);
      return rowToEvent(row);
    } catch (err) {
      if (err instanceof LedgerError) throw err;
      throw new LedgerError(`task_event 插入失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 按 (ts, id) 升序返回任务事件流 */
  listEvents(taskId: string): TaskEvent[] {
    const rows = this.#db
      .prepare('SELECT * FROM task_event WHERE task_id = ? ORDER BY ts ASC, id ASC')
      .all(taskId) as TaskEventRow[];
    return rows.map(rowToEvent);
  }

  /** 保留策略原语：删除 cutoff 之前的事件（30 天清理调度由 lifecycle 批次编排） */
  pruneEventsBefore(cutoffTs: number): number {
    const result = this.#db.prepare('DELETE FROM task_event WHERE ts < ?').run(cutoffTs);
    return Number(result.changes);
  }

  // ---- message（mailbox，pull-only） ----

  appendMessage(input: AppendMessageInput): MessageRecord {
    if (!isMessageKind(input.kind)) {
      throw new LedgerError(`非法消息类型: ${String(input.kind)}`);
    }
    try {
      const result = this.#db
        .prepare(
          `INSERT INTO message (corr_id, from_agent, to_agent, kind, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.corrId ?? null,
          input.fromAgent ?? null,
          input.toAgent ?? null,
          input.kind,
          JSON.stringify(input.body),
          input.createdAt ?? Date.now(),
        );
      // 存量上限 20 条滚动：优先淘汰已消费的旧消息
      this.#enforceMessageCap();
      const id = Number(result.lastInsertRowid);
      const row = this.#db.prepare('SELECT * FROM message WHERE id = ?').get(id) as
        | MessageRow
        | undefined;
      if (row === undefined) throw new LedgerError(`message 插入后回读失败 (id=${id})`);
      return rowToMessage(row);
    } catch (err) {
      if (err instanceof LedgerError) throw err;
      throw new LedgerError(`message 插入失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * pull-only 消费：取回未消费消息并打 consumed_at 标记（事务内完成）。
   * 返回的消息记录带消费时间；再取即空（跨重启持久）。
   */
  takeMessages(options: TakeMessagesOptions = {}): MessageRecord[] {
    const limit = options.limit ?? MESSAGE_STORE_CAP;
    return this.#db.transaction((): MessageRecord[] => {
      const where: string[] = ['consumed_at IS NULL'];
      const params: Array<string | number> = [];
      if (options.kind !== undefined) {
        where.push('kind = ?');
        params.push(options.kind);
      }
      if (options.corrId !== undefined) {
        where.push('corr_id = ?');
        params.push(options.corrId);
      }
      if (options.toAgent !== undefined) {
        where.push('to_agent = ?');
        params.push(options.toAgent);
      }
      const rows = this.#db
        .prepare(`SELECT * FROM message WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT ?`)
        .all(...params, limit) as MessageRow[];
      if (rows.length === 0) return [];

      const now = Date.now();
      const consume = this.#db.prepare('UPDATE message SET consumed_at = ? WHERE id = ?');
      for (const row of rows) consume.run(now, row.id);
      return rows.map((row) => ({ ...rowToMessage(row), consumedAt: now }));
    })();
  }

  countMessages(options: { unconsumedOnly?: boolean } = {}): number {
    const row = options.unconsumedOnly === true
      ? (this.#db.prepare('SELECT COUNT(*) AS n FROM message WHERE consumed_at IS NULL').get() as { n: number })
      : (this.#db.prepare('SELECT COUNT(*) AS n FROM message').get() as { n: number });
    return row.n;
  }

  /** 保留策略原语：删除 cutoff 之前已消费的消息（消费后 7 天清理，调度归 lifecycle） */
  pruneConsumedMessagesBefore(cutoffTs: number): number {
    const result = this.#db
      .prepare('DELETE FROM message WHERE consumed_at IS NOT NULL AND consumed_at < ?')
      .run(cutoffTs);
    return Number(result.changes);
  }

  #enforceMessageCap(): void {
    // 保留最新 20 条：未消费优先（已消费的先淘汰）
    this.#db
      .prepare(
        `DELETE FROM message WHERE id NOT IN (
           SELECT id FROM (
             SELECT id FROM message
             ORDER BY CASE WHEN consumed_at IS NULL THEN 0 ELSE 1 END ASC, id DESC
             LIMIT ?
           )
         )`,
      )
      .run(MESSAGE_STORE_CAP);
  }

  // ---- 维护 ----

  /** WAL checkpoint（TRUNCATE）：查询前确认主库已吸收 WAL（坑#7） */
  checkpoint(): void {
    this.#db.pragma('wal_checkpoint(TRUNCATE)');
  }

  /** 当前 WAL 模式确认（自检/测试用） */
  journalMode(): string {
    return String(this.#db.pragma('journal_mode', { simple: true }));
  }

  foreignKeysEnabled(): boolean {
    return Number(this.#db.pragma('foreign_keys', { simple: true })) === 1;
  }

  close(): void {
    this.#db.close();
  }
}

function newTaskId(): string {
  return `hboc_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

function serializeJson(value: Record<string, unknown> | null | undefined): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}
