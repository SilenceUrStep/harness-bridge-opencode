/**
 * tests/observability/mailbox-write.test.ts — settle→task.result mailbox 写入端单测（P3）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSubagentCollector, type SettledInfo } from '../../src/hooks/subagent-events.js';
import { notifySettlement } from '../../src/observability/alerts.js';
import { makeTestRuntime, type TestRuntime } from '../tools/helpers.js';

let env: TestRuntime;
let clock: number;

beforeEach(() => {
  clock = 1_700_000_000_000;
  env = makeTestRuntime({ now: () => clock });
});
afterEach(() => {
  env.ledger.close();
});

describe('settle → mailbox task.result 写入', () => {
  it('onEnded 结算成功 → message 表写入 result 消息（corrId=meta.runId，body 含状态/摘要）', async () => {
    const rec = env.ledger.insertTask({ tag: 'wb-dev', title: '任务A', status: 'running', source: 'acp', startedAt: clock - 60_000, meta: { runId: 'run_m1' } });
    // settle 时 ledger.updateTaskStatus + appendMessage 由 index.ts onSettled 接线；
    // 单测直接验证 collector 结算 + 手动模拟 onSettled 写入路径的 ledger 行为
    const settled: SettledInfo[] = [];
    const collector = createSubagentCollector({
      ledger: () => env.ledger,
      onSettled: (info) => {
        settled.push(info);
        // 模拟 index.ts onSettled 的 mailbox 写入（同款字段）
        env.ledger.appendMessage({
          kind: 'result',
          corrId: (info.record.meta?.['runId'] as string | undefined) ?? info.taskId,
          fromAgent: 'harness-bridge-opencode',
          body: { taskId: info.taskId, status: info.record.status, outcome: info.outcome },
        });
      },
    });
    await collector.onEnded({ runId: 'run_m1', outcome: 'ok', endedAt: clock });
    expect(settled.length).toBe(1);
    expect(settled[0]!.record.status).toBe('success');
    const messages = env.ledger.takeMessages({});
    expect(messages.length).toBe(1);
    expect(messages[0]!.kind).toBe('result');
    expect(messages[0]!.corrId).toBe('run_m1');
    expect((messages[0]!.body as Record<string, unknown>)['status']).toBe('success');
    // 再取为空（pull-only 消费语义）
    expect(env.ledger.takeMessages({}).length).toBe(0);
  });

  it('mailbox 存量 20 条滚动收敛（appendMessage 就地裁剪）', () => {
    for (let i = 0; i < 25; i += 1) {
      env.ledger.appendMessage({ kind: 'notify', body: { seq: i } });
    }
    const messages = env.ledger.takeMessages({});
    expect(messages.length).toBe(20);
    expect((messages[0]!.body as Record<string, unknown>)['seq']).toBe(5); // 最早的 5 条被挤出
  });
});
