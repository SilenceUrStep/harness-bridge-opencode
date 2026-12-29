/**
 * tests/hooks/statusline.test.ts — message_sending 状态行钩子离线单测（fail-open 全覆盖）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendStatusBlock,
  buildStatusBlock,
  collectStatusItems,
  createStatusLineHook,
  hasStatusLine,
  ledgerRunningItems,
  parseTaskboardRunning,
  STATUS_LINE_PREFIX,
} from '../../src/hooks/statusline.js';
import { makeTestRuntime, type TestRuntime } from '../tools/helpers.js';

let env: TestRuntime;
let clock: number;
const NOW = () => clock;

beforeEach(() => {
  clock = 1_700_000_000_000;
  env = makeTestRuntime({ now: NOW });
});
afterEach(() => {
  env.ledger.close();
});

const TASKBOARD = `# 任务板

## 🔄 进行中

- [hboc_t1] 重构登录（wb-dev）
- 手写条目：数据迁移

## ✅ 完成

- 已完成事项
`;

describe('taskboard.md「进行中」段解析（防御性）', () => {
  it('提取进行中段列表项；跨段即止（完成段不混入）', () => {
    const entries = parseTaskboardRunning(TASKBOARD);
    expect(entries).toEqual(['[hboc_t1] 重构登录（wb-dev）', '手写条目：数据迁移']);
  });

  it('无进行中段 / 空段 / 空串 → 空数组（格式漂移不抛错）', () => {
    expect(parseTaskboardRunning('## 完成\n- x')).toEqual([]);
    expect(parseTaskboardRunning('## 进行中\n')).toEqual([]);
    expect(parseTaskboardRunning('')).toEqual([]);
    expect(parseTaskboardRunning('普通文本没有标题')).toEqual([]);
  });

  it('英文段标题 in-progress 变体同样识别', () => {
    expect(parseTaskboardRunning('### In-Progress\n- item')).toEqual(['item']);
  });
});

describe('状态行块构建', () => {
  it('0 条 → null（不追加，零噪音）', () => {
    expect(buildStatusBlock([], 5)).toBeNull();
  });

  it('有条目：前缀表头 + 条目行（状态 · 已耗时）', () => {
    const block = buildStatusBlock(
      [
        { name: 'wb-dev·重构登录', status: 'running', elapsed: '3m' },
        { name: 'taskboard 条目', status: '进行中', elapsed: '' },
      ],
      5,
    );
    if (block === null) throw new Error('应生成状态行');
    expect(block).toContain(`${STATUS_LINE_PREFIX} 当前后台任务 2 个：`);
    expect(block).toContain('- wb-dev·重构登录（running · 3m）');
    expect(block).toContain('- taskboard 条目（进行中）');
  });

  it('超 5 条折叠：只展示 5 条 + 折叠行', () => {
    const items = Array.from({ length: 8 }, (_, i) => ({ name: `任务 ${i}`, status: 'running', elapsed: '' }));
    const block = buildStatusBlock(items, 5);
    if (block === null) throw new Error('应生成状态行');
    const lines = block.split('\n');
    expect(lines.length).toBe(7); // 表头 + 5 条 + 折叠行
    expect(block).toContain('…等共 8 个（已折叠）');
    expect(block).not.toContain('任务 7（');
  });
});

describe('追加位置与防重', () => {
  it('追加到消息末尾', () => {
    const next = appendStatusBlock('普通回复正文', '状态行块');
    expect(next).toBe('普通回复正文\n状态行块');
  });

  it('MEDIA 指令行前插入（MEDIA 保持独立末行）', () => {
    const next = appendStatusBlock('回复正文\nMEDIA: file.png', '状态行块');
    expect(next.startsWith('回复正文\n状态行块\n\nMEDIA:')).toBe(true);
    expect(next.trimEnd().endsWith('MEDIA: file.png')).toBe(true);
  });

  it('消息开头即 MEDIA：状态行插在最前', () => {
    const next = appendStatusBlock('MEDIA: file.png', '状态行块');
    expect(next.startsWith('状态行块')).toBe(true);
  });

  it('hasStatusLine：已含 [harness-bridge 前缀 → true（手写状态行不重复）', () => {
    expect(hasStatusLine('正文\n[harness-bridge-opencode] 当前后台任务 1 个：')).toBe(true);
    expect(hasStatusLine('正文')).toBe(false);
  });
});

describe('双源合并（台账 running + taskboard，去重）', () => {
  it('台账 running 转条目（tag·title · 状态 · 已耗时）', () => {
    const rec = env.ledger.insertTask({ tag: 'wb-dev', title: '重构登录模块', status: 'running', source: 'acp', startedAt: clock - 180_000 });
    const items = collectStatusItems({ ledger: () => env.ledger, now: NOW });
    expect(items.length).toBe(1);
    expect(items[0]?.name).toBe('wb-dev·重构登录模块');
    expect(items[0]?.elapsed).toBe('3m');
    expect(rec.id).toContain('hboc_');
  });

  it('taskboard 引用台账 running id 的条目去重（不双报）', () => {
    const rec = env.ledger.insertTask({ tag: 'wb-dev', title: '重构登录', status: 'running', source: 'acp', startedAt: clock });
    const taskboard = `## 进行中\n- [${rec.id}] 重构登录\n`;
    const items = collectStatusItems({
      ledger: () => env.ledger,
      taskboardFile: 'taskboard.md',
      now: NOW,
      readFile: () => taskboard,
      fileExists: () => true,
    });
    expect(items.length).toBe(1);
    expect(items[0]?.status).toBe('running'); // 台账版（有耗时），taskboard 版被去重
  });

  it('taskboard 独有条目补入（状态=进行中 无耗时）', () => {
    const taskboard = TASKBOARD;
    const items = collectStatusItems({
      ledger: () => env.ledger,
      taskboardFile: 'taskboard.md',
      now: NOW,
      readFile: () => taskboard,
      fileExists: () => true,
    });
    expect(items.length).toBe(2);
    expect(items[1]).toMatchObject({ name: '手写条目：数据迁移', status: '进行中', elapsed: '' });
  });

  it('taskboard 文件缺失：fail-open 只用台账单源（不抛错）', () => {
    env.ledger.insertTask({ tag: 'wb-dev', title: 'a', status: 'running', source: 'acp', startedAt: clock });
    const items = collectStatusItems({
      ledger: () => env.ledger,
      taskboardFile: '/missing/taskboard.md',
      now: NOW,
      fileExists: () => false,
    });
    expect(items.length).toBe(1);
  });

  it('taskboard 读取异常：fail-open 静默（台账条目仍输出）', () => {
    env.ledger.insertTask({ tag: 'wb-dev', title: 'a', status: 'running', source: 'acp', startedAt: clock });
    const items = collectStatusItems({
      ledger: () => env.ledger,
      taskboardFile: 'taskboard.md',
      now: NOW,
      readFile: () => {
        throw new Error('EIO');
      },
      fileExists: () => true,
    });
    expect(items.length).toBe(1);
  });

  it('台账查询异常：fail-open（继续 taskboard 单源）', () => {
    const items = collectStatusItems({
      ledger: () => {
        throw new Error('ledger closed');
      },
      taskboardFile: 'taskboard.md',
      now: NOW,
      readFile: () => TASKBOARD,
      fileExists: () => true,
    });
    expect(items.length).toBe(2); // taskboard 两条
  });
});

describe('message_sending 钩子处理器（端到端）', () => {
  it('普通出站消息：追加状态行（台账+taskboard 双源）', async () => {
    env.ledger.insertTask({ tag: 'wb-dev', title: '后台重构', status: 'running', source: 'acp', startedAt: clock - 60_000 });
    const handler = createStatusLineHook({ ledger: () => env.ledger, now: NOW });
    const result = await handler({ content: '好的，我来处理。' }, {});
    expect(result?.content).toContain('好的，我来处理。');
    expect(result?.content).toContain(`${STATUS_LINE_PREFIX} 当前后台任务 1 个：`);
    expect(result?.content).toContain('后台重构');
  });

  it('无 running 任务：不追加（undefined 原样发送，零噪音）', async () => {
    const handler = createStatusLineHook({ ledger: () => env.ledger, now: NOW });
    await expect(handler({ content: '无任务回复' }, {})).resolves.toBeUndefined();
  });

  it('空消息 / NO_REPLY：不处理', async () => {
    const handler = createStatusLineHook({
      ledger: () => env.ledger,
      now: NOW,
      taskboardFile: 'taskboard.md',
      readFile: () => TASKBOARD,
      fileExists: () => true,
    });
    await expect(handler({ content: '' }, {})).resolves.toBeUndefined();
    await expect(handler({ content: 'NO_REPLY' }, {})).resolves.toBeUndefined();
  });

  it('消息已含 [harness-bridge 状态行：跳过不重复', async () => {
    env.ledger.insertTask({ tag: 'wb-dev', title: 'a', status: 'running', source: 'acp', startedAt: clock });
    const handler = createStatusLineHook({ ledger: () => env.ledger, now: NOW });
    const content = `正文\n${STATUS_LINE_PREFIX} 当前后台任务 1 个：\n- 手写`;
    await expect(handler({ content }, {})).resolves.toBeUndefined();
  });

  it('超 5 条折叠端到端：台账 6 条 running → 折叠行出现', async () => {
    for (let i = 0; i < 6; i += 1) {
      env.ledger.insertTask({ tag: 'wb-dev', title: `任务 ${i}`, status: 'running', source: 'acp', startedAt: clock });
    }
    const handler = createStatusLineHook({ ledger: () => env.ledger, now: NOW });
    const result = await handler({ content: '回复' }, {});
    expect(result?.content).toContain('当前后台任务 6 个：');
    expect(result?.content).toContain('…等共 6 个（已折叠）');
  });

  it('钩子内部异常（ledger 抛错且 taskboard 无效）→ undefined fail-open 不阻断发送', async () => {
    const handler = createStatusLineHook({
      ledger: () => {
        throw new Error('boom');
      },
      now: NOW,
    });
    await expect(handler({ content: '正文' }, {})).resolves.toBeUndefined();
  });
});

describe('台账条目独立函数', () => {
  it('ledgerRunningItems：长标题截断 60 字符；未 started 任务无耗时', () => {
    const rec = env.ledger.insertTask({ tag: 'wb-dev', title: '长'.repeat(100), status: 'running', source: 'acp', startedAt: clock });
    const items = ledgerRunningItems(env.ledger.listTasks({ status: 'running' }), clock);
    expect(items[0]?.name.length).toBeLessThanOrEqual(61);
    expect(items[0]?.name.endsWith('…')).toBe(true);
    expect(rec.id).not.toBe('');
  });

  it('未 started（pending-confirm 场景复用）→ elapsed 空串', () => {
    const items = ledgerRunningItems(
      [{ ...env.ledger.insertTask({ tag: 't', title: 'x', status: 'pending-confirm', source: 'acp', startedAt: null }), status: 'pending-confirm' }],
      clock,
    );
    expect(items[0]?.elapsed).toBe('');
  });
});
