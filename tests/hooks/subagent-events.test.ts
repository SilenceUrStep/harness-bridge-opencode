/**
 * tests/hooks/subagent-events.test.ts — subagent 三事件辅助通道离线单测
 * （outcome 全映射 / sessionKey 映射与串台防御 / 三路终态结算幂等）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSubagentCollector,
  lifecycleToOutcome,
  mapOutcome,
  matchTaskForEvent,
  type SettledInfo,
} from '../../src/hooks/subagent-events.js';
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

/** 种子 running 任务并绑定 runId/label（模拟 oc_run 派单产物） */
function seedRunning(overrides: { runId?: string; label?: string; sessionId?: string } = {}) {
  const rec = env.ledger.insertTask({
    tag: 'wb-dev',
    title: '子代理任务',
    status: 'running',
    source: 'acp',
    startedAt: clock - 60_000,
    meta: { ...(overrides.runId ? { runId: overrides.runId } : {}), ...(overrides.label ? { label: overrides.label } : {}) },
    sessionId: overrides.sessionId ?? null,
  });
  return rec;
}

describe('outcome 枚举映射（01 §1.7 全量口径）', () => {
  it('ok → success（不告警）；error → failed（告警）', () => {
    expect(mapOutcome('ok')).toMatchObject({ status: 'success', alertWorthy: false });
    expect(mapOutcome('error')).toMatchObject({ status: 'failed', alertWorthy: true });
  });

  it('timeout → timeout；killed → failed 附原因；均告警', () => {
    expect(mapOutcome('timeout')).toMatchObject({ status: 'timeout', alertWorthy: true });
    const killed = mapOutcome('killed');
    expect(killed.status).toBe('failed');
    expect(killed.reason).toContain('killed');
    expect(killed.alertWorthy).toBe(true);
  });

  it('reset/deleted → lost 附原因（会话丢失口径）；均告警', () => {
    expect(mapOutcome('reset')).toMatchObject({ status: 'lost', alertWorthy: true });
    expect(mapOutcome('reset').reason).toContain('lost');
    expect(mapOutcome('deleted')).toMatchObject({ status: 'lost', alertWorthy: true });
  });

  it('未知枚举 → status null（不定态 fail-loud，终态留给主通道）', () => {
    const unknown = mapOutcome('detonated');
    expect(unknown.status).toBeNull();
    expect(unknown.reason).toContain('detonated');
    expect(mapOutcome(undefined).status).toBeNull();
  });
});

describe('事件 → 任务匹配（辅助通道映射键）', () => {
  it('meta.runId 优先；其次 sessionId；再次 meta.label', () => {
    const rec = seedRunning({ runId: 'run_1', label: 'hboc:wb-dev' });
    expect(matchTaskForEvent(env.ledger, { runId: 'run_1' })?.id).toBe(rec.id);
    expect(matchTaskForEvent(env.ledger, { label: 'hboc:wb-dev' })?.id).toBe(rec.id);
    const bySession = seedRunning({});
    env.ledger.updateTaskStatus(bySession.id, 'running', { sessionId: 'sess_9' });
    expect(matchTaskForEvent(env.ledger, { runId: 'sess_9' })?.id).toBe(bySession.id);
  });

  it('无匹配 → null（辅助通道不建卡）', () => {
    expect(matchTaskForEvent(env.ledger, { runId: 'ghost' })).toBeNull();
    expect(matchTaskForEvent(env.ledger, {})).toBeNull();
  });

  it('childSessionKey 已是台账 sessionId → 命中（progress/ended 场景）', () => {
    const rec = seedRunning({});
    env.ledger.updateTaskStatus(rec.id, 'running', { sessionId: 'child_1' });
    expect(matchTaskForEvent(env.ledger, { childSessionKey: 'child_1' })?.id).toBe(rec.id);
  });
});

describe('onSpawned / onProgress（sessionKey 映射回补）', () => {
  it('spawned：meta 回填 runId/sessionKey/agentId，spawned 事件落卡', async () => {
    const rec = seedRunning({ runId: 'run_42', label: 'hboc:wb-dev' });
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onSpawned({ runId: 'run_42', childSessionKey: 'child_42', agentId: 'coder', resolvedModel: 'glm' });
    const updated = env.ledger.getTask(rec.id);
    expect(updated?.sessionId).toBe('child_42');
    expect(updated?.meta?.['runId']).toBe('run_42');
    expect(updated?.meta?.['sessionKey']).toBe('child_42');
    expect(updated?.meta?.['agentId']).toBe('coder');
    expect(env.ledger.listEvents(rec.id).some((e) => e.kind === 'spawned')).toBe(true);
    expect(collector.stats().spawnMapped).toBe(1);
  });

  it('未匹配 spawned：计数不落卡（主通道负责建卡）', async () => {
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onSpawned({ runId: 'ghost' });
    expect(collector.stats().spawnUnmatched).toBe(1);
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('progress(started)：兼做映射回补（ACP 路径只有 progress(started)）', async () => {
    const rec = seedRunning({ runId: 'run_7' });
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onProgress({ phase: 'started', runId: 'run_7', childSessionKey: 'child_7' });
    expect(env.ledger.getTask(rec.id)?.sessionId).toBe('child_7');
    expect(collector.stats().spawnMapped).toBe(1);
  });

  it('progress 非 started 相位：追加 progress 事件（不定态）', async () => {
    const rec = seedRunning({ runId: 'run_8', sessionId: 'child_8' });
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onProgress({ phase: 'delta', runId: 'run_8', childSessionKey: 'child_8' });
    const events = env.ledger.listEvents(rec.id);
    expect(events.some((e) => e.kind === 'progress')).toBe(true);
    expect(collector.stats().progressEvents).toBe(1);
  });

  it('串台防御：childSessionKey 与台账已知 sessionId 不匹配 → 丢弃 + 计数', async () => {
    const rec = seedRunning({ runId: 'run_9', sessionId: 'child_9' });
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onProgress({ phase: 'delta', runId: 'run_9', childSessionKey: 'foreign_child' });
    expect(env.ledger.listEvents(rec.id).length).toBe(0);
    expect(collector.stats().progressDropped).toBe(1);
  });
});

describe('onEnded（终态结算 + 幂等 + 告警路由回调）', () => {
  it('outcome=ok → success 终态 + result 事件 + onSettled 回调', async () => {
    const rec = seedRunning({ runId: 'run_ok' });
    const onSettled = vi.fn();
    const collector = createSubagentCollector({ ledger: () => env.ledger, now: () => clock, onSettled });
    await collector.onEnded({ runId: 'run_ok', outcome: 'ok', endedAt: clock });
    const updated = env.ledger.getTask(rec.id);
    expect(updated?.status).toBe('success');
    expect(updated?.durationMs).toBe(60_000); // endedAt-startedAt 自动算
    expect(env.ledger.listEvents(rec.id).some((e) => e.kind === 'result')).toBe(true);
    expect(onSettled).toHaveBeenCalledTimes(1);
    const info = onSettled.mock.calls[0]?.[0] as SettledInfo;
    expect(info.taskId).toBe(rec.id);
    expect(info.mapping.status).toBe('success');
    expect(info.applied).toBe(true);
  });

  it('outcome=error/timeout/killed → failed/timeout 终态 + errorText', async () => {
    for (const [outcome, status] of [['error', 'failed'], ['timeout', 'timeout'], ['killed', 'failed']] as const) {
      const rec = seedRunning({ runId: `run_${outcome}` });
      const collector = createSubagentCollector({ ledger: () => env.ledger });
      await collector.onEnded({ runId: `run_${outcome}`, outcome, error: 'boom' });
      const updated = env.ledger.getTask(rec.id);
      expect(updated?.status).toBe(status);
      expect(updated?.errorText).toContain('boom');
    }
  });

  it('outcome=reset/deleted → lost 附原因（会话丢失）', async () => {
    for (const outcome of ['reset', 'deleted'] as const) {
      const rec = seedRunning({ runId: `run_${outcome}` });
      const collector = createSubagentCollector({ ledger: () => env.ledger });
      await collector.onEnded({ runId: `run_${outcome}`, outcome });
      const updated = env.ledger.getTask(rec.id);
      expect(updated?.status).toBe('lost');
      expect(updated?.errorText).toContain(outcome);
      expect(updated?.meta?.['lostReason']).toBeUndefined();
      expect(updated?.meta?.['outcome']).toBe(outcome);
    }
  });

  it('未知 outcome：fail-loud 记录原文不定态（result 事件 + onUnknownOutcome），不改状态', async () => {
    const rec = seedRunning({ runId: 'run_weird' });
    const onUnknown = vi.fn();
    const collector = createSubagentCollector({ ledger: () => env.ledger, onUnknownOutcome: onUnknown });
    await collector.onEnded({ runId: 'run_weird', outcome: 'detonated' });
    expect(env.ledger.getTask(rec.id)?.status).toBe('running'); // 终态留给主通道
    const events = env.ledger.listEvents(rec.id);
    const raw = events.find((e) => e.kind === 'result');
    expect(raw?.payload).toMatchObject({ unknownOutcome: true, rawOutcome: 'detonated' });
    expect(onUnknown).toHaveBeenCalledWith({ taskId: rec.id, outcome: 'detonated' });
    expect(collector.stats().unknownOutcomes).toBe(1);
  });

  it('终态已先到先得：晚到的 ended 不覆写（记录已非 running → unmatched，台账终态不变）', async () => {
    const rec = seedRunning({ runId: 'run_dup' });
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onEnded({ runId: 'run_dup', outcome: 'ok' });
    expect(env.ledger.getTask(rec.id)?.status).toBe('success');
    await collector.onEnded({ runId: 'run_dup', outcome: 'error', error: '晚到的失败' });
    const updated = env.ledger.getTask(rec.id);
    expect(updated?.status).toBe('success'); // 终态不覆写（先到先得）
    expect(updated?.errorText).toBeNull();
    // 记录已离 running 名单 → 辅助通道视为无匹配（不建卡不定态；ledger.updateTaskStatus
    // 的 terminal-settled 幂等保护在 P0-2 ledger 用例覆盖）
    expect(collector.stats().endedUnmatched).toBe(1);
    expect(collector.stats().endedSettled).toBe(1);
    // ledger 层终态幂等直证：terminal-settled 保护拒绝覆写
    const direct = env.ledger.updateTaskStatus(rec.id, 'timeout', { errorText: 'again' });
    expect(direct.applied).toBe(false);
    expect(direct.reason).toBe('terminal-settled');
  });

  it('onSettled 回调抛异常：不影响台账终态（告警链路自身兜底）', async () => {
    const rec = seedRunning({ runId: 'run_cb' });
    const collector = createSubagentCollector({
      ledger: () => env.ledger,
      onSettled: () => {
        throw new Error('alert 通道炸了');
      },
    });
    await collector.onEnded({ runId: 'run_cb', outcome: 'ok' });
    expect(env.ledger.getTask(rec.id)?.status).toBe('success');
    expect(collector.stats().endedSettled).toBe(1);
  });

  it('无匹配任务 + 已知 outcome → 计数 endedUnmatched（不建卡不定态）', async () => {
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onEnded({ runId: 'ghost', outcome: 'ok' });
    expect(collector.stats().endedUnmatched).toBe(1);
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('onError 留痕：钩子体异常经 onError 上报（不抛出）', async () => {
    const onError = vi.fn();
    const collector = createSubagentCollector({
      ledger: () => {
        throw new Error('ledger closed');
      },
      onError,
    });
    await collector.onSpawned({ runId: 'x' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('subagent_spawned');
  });

  it('无匹配任务 + 未知 outcome → fail-loud onUnknownOutcome(taskId=null)', async () => {
    const onUnknown = vi.fn();
    const collector = createSubagentCollector({ ledger: () => env.ledger, onUnknownOutcome: onUnknown });
    await collector.onEnded({ runId: 'ghost', outcome: '???' });
    expect(onUnknown).toHaveBeenCalledWith({ taskId: null, outcome: '???' });
  });
});

describe('onLifecycleEvent（lifecycle 流主通道；03 §2.2）', () => {
  it('phase:end + stopReason → success 结算（sessionKey 匹配）', async () => {
    const rec = seedRunning({ label: 'hboc:notag' });
    env.ledger.updateTaskStatus(rec.id, 'running', { sessionId: 'child_lc_1' });
    const settled: SettledInfo[] = [];
    const collector = createSubagentCollector({ ledger: () => env.ledger, onSettled: (i) => settled.push(i) });
    await collector.onLifecycleEvent({
      stream: 'lifecycle',
      sessionKey: 'child_lc_1',
      data: { phase: 'end', stopReason: 'completed', terminalReply: { disposition: 'accepted' } },
    });
    expect(env.ledger.getTask(rec.id)?.status).toBe('success');
    expect(settled[0]?.source).toBe('agent_lifecycle');
    expect(settled[0]?.outcome).toBe('ok');
  });

  it('phase:error（error 文本）→ failed 结算并告警', async () => {
    const rec = seedRunning({});
    env.ledger.updateTaskStatus(rec.id, 'running', { meta: { sessionKey: 'child_lc_2' } });
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onLifecycleEvent({
      stream: 'lifecycle',
      sessionKey: 'child_lc_2',
      data: { phase: 'error', error: 'ACP adapter crashed' },
    });
    expect(env.ledger.getTask(rec.id)?.status).toBe('failed');
  });

  it('timeoutPhase → timeout；unknown 相位/中间态/未绑定 → 不动（终态留给其余路）', async () => {
    const rec = seedRunning({});
    env.ledger.updateTaskStatus(rec.id, 'running', { sessionId: 'child_lc_3' });
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onLifecycleEvent({ sessionKey: 'child_lc_3', data: { phase: 'start' } });
    await collector.onLifecycleEvent({ sessionKey: 'child_lc_3', data: { phase: 'end' } });
    expect(env.ledger.getTask(rec.id)?.status).toBe('running');
    await collector.onLifecycleEvent({
      sessionKey: 'child_lc_3',
      data: { phase: 'end', timeoutPhase: 'run-timeout' },
    });
    expect(env.ledger.getTask(rec.id)?.status).toBe('timeout');
    const unbound = seedRunning({});
    await collector.onLifecycleEvent({ sessionKey: 'nowhere', data: { phase: 'end', stopReason: 'completed' } });
    expect(env.ledger.getTask(unbound.id)?.status).toBe('running');
  });

  it('与 subagent_ended 双路幂等（先到先得，终态不覆写）', async () => {
    const rec = seedRunning({ runId: 'run_lc' });
    const collector = createSubagentCollector({ ledger: () => env.ledger });
    await collector.onEnded({ runId: 'run_lc', outcome: 'ok', endedAt: clock });
    await collector.onLifecycleEvent({
      sessionKey: 'child_lc_4',
      data: { phase: 'error', error: 'late frame' },
    });
    expect(env.ledger.getTask(rec.id)?.status).toBe('success');
  });
});

describe('lifecycleToOutcome（旧插件同款映射）', () => {
  it('timeout/error/aborted/ok/unknown 全枚举', () => {
    expect(lifecycleToOutcome({ timeoutPhase: 'x' })).toBe('timeout');
    expect(lifecycleToOutcome({ stopReason: 'timeout' })).toBe('timeout');
    expect(lifecycleToOutcome({ error: 'boom' })).toBe('error');
    expect(lifecycleToOutcome({ aborted: true })).toBe('cancelled');
    expect(lifecycleToOutcome({ stopReason: 'completed' })).toBe('ok');
    expect(lifecycleToOutcome({ terminalReply: { disposition: 'accepted' } })).toBe('ok');
    expect(lifecycleToOutcome(undefined)).toBe('unknown');
    expect(lifecycleToOutcome({ phase: 'end' })).toBe('unknown');
  });
});
