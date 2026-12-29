import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Ledger, LedgerError, MESSAGE_STORE_CAP } from '../../src/core/ledger.js';

let dir: string;
let dbPath: string;
let ledger: Ledger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hboc-ledger-'));
  dbPath = join(dir, 'ledger.db');
  ledger = new Ledger(dbPath);
});

afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('core/ledger — 三表 DDL 与 PRAGMA（03 §4.2 / §3.4 坑#7）', () => {
  it('task / task_event / message 三表与三个索引建齐', () => {
    const raw = new Database(dbPath, { readonly: true });
    try {
      const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(tables).toEqual(expect.arrayContaining(['task', 'task_event', 'message']));
      const indexes = (raw.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(indexes).toEqual(expect.arrayContaining(['idx_task_status', 'idx_task_tag', 'idx_event_task']));
    } finally {
      raw.close();
    }
  });

  it('task 表字段与 03 §4.2 对齐（含 NOT NULL 约束与主键）', () => {
    const cols = ledgerTaskColumns();
    expect(cols.map((c) => c.name)).toEqual([
      'id', 'tag', 'agent', 'cwd', 'model', 'title', 'status', 'source',
      'session_id', 'pid', 'exit_code', 'error_text', 'cost_tokens',
      'started_at', 'ended_at', 'duration_ms', 'meta',
    ]);
    const byName = new Map(cols.map((c) => [c.name, c]));
    expect(byName.get('id')?.pk).toBe(1);
    expect(byName.get('status')?.notnull).toBe(1);
    expect(byName.get('source')?.notnull).toBe(1);
    expect(byName.get('tag')?.notnull).toBe(0);
  });

  it('task_event 表字段对齐（外键引用 task.id）', () => {
    const cols = ledgerTableColumns('task_event');
    expect(cols.map((c) => c.name)).toEqual(['id', 'task_id', 'ts', 'kind', 'payload']);
    const foreignKeys = new Database(dbPath, { readonly: true })
      .prepare('PRAGMA foreign_key_list(task_event)')
      .all() as Array<{ table: string; from: string; to: string }>;
    expect(foreignKeys.map((fk) => ({ table: fk.table, from: fk.from, to: fk.to }))).toEqual([
      { table: 'task', from: 'task_id', to: 'id' },
    ]);
  });

  it('message 表字段对齐（mailbox：body NOT NULL + 消费标记）', () => {
    const cols = ledgerTableColumns('message');
    expect(cols.map((c) => c.name)).toEqual(['id', 'corr_id', 'from_agent', 'to_agent', 'kind', 'body', 'created_at', 'consumed_at']);
    const byName = new Map(cols.map((c) => [c.name, c]));
    expect(byName.get('body')?.notnull).toBe(1);
    expect(byName.get('kind')?.notnull).toBe(1);
  });

  it('WAL 模式 + foreign_keys=ON 生效', () => {
    expect(ledger.journalMode()).toBe('wal');
    expect(ledger.foreignKeysEnabled()).toBe(true);
  });

  it('checkpoint 幂等可重复调用', () => {
    expect(() => {
      ledger.checkpoint();
      ledger.checkpoint();
    }).not.toThrow();
  });
});

describe('core/ledger — task 写入与回读', () => {
  it('insertTask 生成 hboc_<ts>_<rand> 主键并默认 startedAt', () => {
    const record = ledger.insertTask({ status: 'running', source: 'acp', tag: 'wb-dev' });
    expect(record.id).toMatch(/^hboc_\d+_[0-9a-f]{12}$/);
    expect(record.startedAt).toBeGreaterThan(0);
    expect(record.status).toBe('running');
    expect(record.source).toBe('acp');
    expect(record.endedAt).toBeNull();
    expect(record.durationMs).toBeNull();
    expect(record.meta).toBeNull();
  });

  it('insertTask 字段回读：显式 id、meta JSON 往返、durationMs 自动计算', () => {
    const record = ledger.insertTask({
      id: 'hboc_fixed_01',
      tag: 'wb-test',
      agent: 'tester',
      cwd: '/work/test',
      model: 'm1',
      title: '任务书摘要',
      status: 'success',
      source: 'headless',
      sessionId: 'sess-1',
      pid: 4242,
      exitCode: 0,
      costTokens: 512,
      startedAt: 1000,
      endedAt: 3500,
      meta: { nested: { b: 'x' }, degraded: false },
    });
    expect(record.id).toBe('hboc_fixed_01');
    expect(record.durationMs).toBe(2500);
    const reread = ledger.getTask('hboc_fixed_01');
    expect(reread).not.toBeNull();
    expect(reread?.meta).toEqual({ nested: { b: 'x' }, degraded: false });
    expect(reread?.title).toBe('任务书摘要');
  });

  it('insertTask 非法 status / source 显性报错（SQLite TEXT 不约束枚举）', () => {
    expect(() =>
      ledger.insertTask({ status: 'done' as never, source: 'acp' }),
    ).toThrow(LedgerError);
    expect(() =>
      ledger.insertTask({ status: 'running', source: 'carrier-pigeon' as never }),
    ).toThrow(LedgerError);
  });

  it('重复 id 插入报 LedgerError', () => {
    ledger.insertTask({ id: 'dup-1', status: 'running', source: 'manual' });
    expect(() => ledger.insertTask({ id: 'dup-1', status: 'running', source: 'manual' })).toThrow(LedgerError);
  });

  it('getTask 未知任务返回 null', () => {
    expect(ledger.getTask('nope')).toBeNull();
  });
});

describe('core/ledger — 状态更新与终态结算幂等（03 §2.2 三路结算）', () => {
  it('running → success：endedAt/durationMs/exitCode 结算 + meta 浅合并', () => {
    const created = ledger.insertTask({
      status: 'running',
      source: 'acp',
      tag: 'wb-dev',
      meta: { dispatch: 'acp' },
    });
    const before = created.startedAt ?? 0;
    const result = ledger.updateTaskStatus(created.id, 'success', {
      exitCode: 0,
      endedAt: before + 5000,
      costTokens: 777,
      meta: { degraded: true },
    });
    expect(result.applied).toBe(true);
    expect(result.record?.status).toBe('success');
    expect(result.record?.durationMs).toBe(5000);
    expect(result.record?.exitCode).toBe(0);
    expect(result.record?.costTokens).toBe(777);
    expect(result.record?.meta).toEqual({ dispatch: 'acp', degraded: true });
  });

  it('终态幂等：先 success 后 failed 跳过（先到先得）', () => {
    const created = ledger.insertTask({ status: 'running', source: 'acp' });
    ledger.updateTaskStatus(created.id, 'success', { exitCode: 0 });
    const second = ledger.updateTaskStatus(created.id, 'failed', { errorText: 'late error' });
    expect(second.applied).toBe(false);
    expect(second.reason).toBe('terminal-settled');
    expect(second.record?.status).toBe('success');
    expect(second.record?.errorText).toBeNull();
  });

  it('同终态补写细节允许（enrich）', () => {
    const created = ledger.insertTask({ status: 'running', source: 'acp' });
    ledger.updateTaskStatus(created.id, 'timeout');
    const enrich = ledger.updateTaskStatus(created.id, 'timeout', { costTokens: 100, pid: 1234 });
    expect(enrich.applied).toBe(true);
    expect(enrich.record?.costTokens).toBe(100);
    expect(enrich.record?.status).toBe('timeout');
  });

  it('updateTaskStatus 未知任务 → missing', () => {
    const result = ledger.updateTaskStatus('ghost', 'success');
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('missing');
    expect(result.record).toBeNull();
  });

  it('pending-confirm → running 恢复（endedAt 清空）', () => {
    const created = ledger.insertTask({ status: 'running', source: 'acp', tag: 'prod-ops' });
    ledger.updateTaskStatus(created.id, 'pending-confirm');
    const resumed = ledger.updateTaskStatus(created.id, 'running');
    expect(resumed.applied).toBe(true);
    expect(resumed.record?.status).toBe('running');
    expect(resumed.record?.endedAt).toBeNull();
    expect(resumed.record?.durationMs).toBeNull();
  });
});

describe('core/ledger — listTasks 查询维度（01 §1.2）', () => {
  beforeEach(() => {
    ledger.insertTask({ id: 't1', status: 'running', source: 'acp', tag: 'wb-dev', agent: 'coder', startedAt: 1000 });
    ledger.insertTask({ id: 't2', status: 'running', source: 'headless', tag: 'wb-test', agent: 'tester', startedAt: 2000 });
    ledger.insertTask({ id: 't3', status: 'success', source: 'acp', tag: 'wb-dev', startedAt: 3000 });
    ledger.insertTask({ id: 't4', status: 'failed', source: 'mgmt', tag: 'mgmt:config', startedAt: 4000 });
  });

  it('按状态过滤（含数组）', () => {
    expect(ledger.listTasks({ status: 'running' }).map((t) => t.id)).toEqual(['t2', 't1']);
    expect(ledger.listTasks({ status: ['success', 'failed'] }).map((t) => t.id)).toEqual(['t4', 't3']);
  });

  it('按标签过滤（含 mgmt:<domain> 口径）', () => {
    expect(ledger.listTasks({ tag: 'wb-dev' }).map((t) => t.id)).toEqual(['t3', 't1']);
    expect(ledger.listTasks({ tag: 'mgmt:config' }).map((t) => t.id)).toEqual(['t4']);
  });

  it('按来源过滤', () => {
    expect(ledger.listTasks({ source: 'mgmt' }).map((t) => t.id)).toEqual(['t4']);
  });

  it('按 agent 过滤', () => {
    expect(ledger.listTasks({ agent: 'tester' }).map((t) => t.id)).toEqual(['t2']);
  });

  it('时间窗过滤（since/until）', () => {
    expect(ledger.listTasks({ since: 2000 }).map((t) => t.id)).toEqual(['t4', 't3', 't2']);
    expect(ledger.listTasks({ until: 2000 }).map((t) => t.id)).toEqual(['t2', 't1']);
    expect(ledger.listTasks({ since: 2000, until: 3000 }).map((t) => t.id)).toEqual(['t3', 't2']);
  });

  it('limit 与 order', () => {
    expect(ledger.listTasks({ limit: 2 }).map((t) => t.id)).toEqual(['t4', 't3']);
    expect(ledger.listTasks({ order: 'asc', limit: 2 }).map((t) => t.id)).toEqual(['t1', 't2']);
    expect(ledger.listTasks({ limit: 2, offset: 1 }).map((t) => t.id)).toEqual(['t3', 't2']);
  });

  it('组合过滤 + 同 tag+source 可支撑重叠派单防御', () => {
    const running = ledger.listTasks({ status: 'running', tag: 'wb-dev', source: 'acp' });
    expect(running.map((t) => t.id)).toEqual(['t1']);
  });

  it('空状态数组返回空集（不产生非法 SQL）', () => {
    expect(ledger.listTasks({ status: [] })).toEqual([]);
  });
});

describe('core/ledger — task_event 事件流', () => {
  it('appendEvent + listEvents 按 (ts,id) 升序', () => {
    const created = ledger.insertTask({ status: 'running', source: 'acp', tag: 'wb-dev' });
    ledger.appendEvent(created.id, 'spawned', { label: 'wb-dev' }, 300);
    ledger.appendEvent(created.id, 'progress', { note: 'step1' }, 100);
    ledger.appendEvent(created.id, 'result', { outcome: 'ok' }, 200);
    const events = ledger.listEvents(created.id);
    expect(events.map((e) => e.kind)).toEqual(['progress', 'result', 'spawned']);
    expect(events[0]?.payload).toEqual({ note: 'step1' });
    expect(events.every((e) => e.taskId === created.id)).toBe(true);
  });

  it('appendEvent 省略 ts 默认取当前时间', () => {
    const created = ledger.insertTask({ status: 'running', source: 'acp' });
    const event = ledger.appendEvent(created.id, 'confirm');
    expect(event.ts).toBeGreaterThan(0);
    expect(event.payload).toBeNull();
  });

  it('appendEvent 未知任务 fail-loud（外键 + 显性报错）', () => {
    expect(() => ledger.appendEvent('ghost', 'spawned')).toThrow(LedgerError);
  });

  it('appendEvent 非法 kind 报错', () => {
    const created = ledger.insertTask({ status: 'running', source: 'acp' });
    expect(() => ledger.appendEvent(created.id, 'party' as never)).toThrow(LedgerError);
  });

  it('pruneEventsBefore 只删 cutoff 之前的事件（30 天保留原语）', () => {
    const created = ledger.insertTask({ status: 'running', source: 'acp' });
    ledger.appendEvent(created.id, 'spawned', undefined, 100);
    ledger.appendEvent(created.id, 'progress', undefined, 200);
    ledger.appendEvent(created.id, 'result', undefined, 300);
    const removed = ledger.pruneEventsBefore(250);
    expect(removed).toBe(2);
    expect(ledger.listEvents(created.id).map((e) => e.ts)).toEqual([300]);
  });
});

describe('core/ledger — message mailbox（pull-only，跨重启持久）', () => {
  it('takeMessages 消费语义：取回即打标记，再取为空', () => {
    const first = ledger.appendMessage({ kind: 'notify', body: { text: 'hi' }, corrId: 'hboc_c1' });
    ledger.appendMessage({ kind: 'result', body: { outcome: 'ok' } });
    expect(first.createdAt).toBeGreaterThan(0);
    expect(first.consumedAt).toBeNull();

    const taken = ledger.takeMessages();
    expect(taken.map((m) => m.kind)).toEqual(['notify', 'result']);
    expect(taken[0]?.body).toEqual({ text: 'hi' });
    expect(taken[0]?.consumedAt).toBeGreaterThan(0);
    expect(ledger.takeMessages()).toEqual([]);
    expect(ledger.countMessages({ unconsumedOnly: true })).toBe(0);
    expect(ledger.countMessages()).toBe(2);
  });

  it('takeMessages 过滤 kind / corrId / toAgent 与 limit', () => {
    ledger.appendMessage({ kind: 'notify', body: {}, toAgent: 'jarvis', corrId: 'c1' });
    ledger.appendMessage({ kind: 'confirm-request', body: {}, toAgent: 'lao-li' });
    ledger.appendMessage({ kind: 'notify', body: {}, corrId: 'c2' });

    // 先按 corrId 精准取回（未消费），再按 kind 消费
    expect(ledger.takeMessages({ corrId: 'c1' }).map((m) => m.corrId)).toEqual(['c1']);
    expect(ledger.takeMessages({ kind: 'notify' })).toHaveLength(1);
    expect(ledger.countMessages({ unconsumedOnly: true })).toBe(1);
    const confirm = ledger.takeMessages({ kind: 'confirm-request', toAgent: 'lao-li' });
    expect(confirm).toHaveLength(1);
    expect(confirm[0]?.toAgent).toBe('lao-li');
    expect(ledger.takeMessages({ limit: 0 })).toEqual([]);
  });

  it(`存量上限 ${MESSAGE_STORE_CAP} 条滚动：已消费的先淘汰`, () => {
    const consumedIds: number[] = [];
    for (let i = 0; i < 5; i++) {
      consumedIds.push(ledger.appendMessage({ kind: 'notify', body: { seq: i } }).id);
    }
    const consumed = ledger.takeMessages({ limit: 5 });
    expect(consumed.map((m) => m.id)).toEqual(consumedIds);

    for (let i = 5; i < 25; i++) {
      ledger.appendMessage({ kind: 'notify', body: { seq: i } });
    }
    expect(ledger.countMessages()).toBe(MESSAGE_STORE_CAP);
    const survivors = ledger.takeMessages({ limit: MESSAGE_STORE_CAP });
    expect(survivors.map((m) => m.body)).toEqual(
      Array.from({ length: 20 }, (_, i) => ({ seq: i + 5 })),
    );
  });

  it('appendMessage 非法 kind 报错', () => {
    expect(() => ledger.appendMessage({ kind: 'shout' as never, body: {} })).toThrow(LedgerError);
  });

  it('pruneConsumedMessagesBefore 只删 cutoff 前已消费的消息（消费后 7 天清理原语）', () => {
    const oldConsumed = ledger.appendMessage({ kind: 'notify', body: {}, createdAt: 100 });
    const freshConsumed = ledger.appendMessage({ kind: 'notify', body: {}, createdAt: 200 });
    const unconsumed = ledger.appendMessage({ kind: 'notify', body: {}, createdAt: 100 });
    ledger.takeMessages({ limit: 2 }); // 消费前两条（按 id 升序）

    // 白盒设定消费时间：老消息 consumed_at=100，新消息 consumed_at=当前时间
    const raw = new Database(dbPath);
    try {
      raw.prepare('UPDATE message SET consumed_at = 100 WHERE id = ?').run(oldConsumed.id);
    } finally {
      raw.close();
    }

    const removed = ledger.pruneConsumedMessagesBefore(1_000);
    expect(removed).toBe(1);
    const rest = ledger.takeMessages();
    expect(rest.map((m) => m.id)).toEqual([unconsumed.id]);
    void freshConsumed;
  });
});

describe('core/ledger — 持久化与重开', () => {
  it('close 后重开数据仍在（WAL 吸收后查询不漏数据，坑#7）', () => {
    const created = ledger.insertTask({ id: 'persist-1', status: 'running', source: 'acp', tag: 'wb-dev' });
    ledger.appendEvent(created.id, 'spawned', { label: 'wb-dev' });
    ledger.appendMessage({ kind: 'notify', body: { hello: 1 } });
    ledger.close();

    const reopened = new Ledger(dbPath);
    try {
      expect(reopened.getTask('persist-1')?.tag).toBe('wb-dev');
      expect(reopened.listEvents('persist-1')).toHaveLength(1);
      expect(reopened.countMessages()).toBe(1);
      expect(reopened.journalMode()).toBe('wal');
    } finally {
      reopened.close();
    }
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface ColumnInfo {
  name: string;
  notnull: number;
  pk: number;
}

function ledgerTableColumns(table: string): ColumnInfo[] {
  const raw = new Database(dbPath, { readonly: true });
  try {
    return raw.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[];
  } finally {
    raw.close();
  }
}

function ledgerTaskColumns(): ColumnInfo[] {
  return ledgerTableColumns('task');
}
