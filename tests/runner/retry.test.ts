/**
 * tests/runner/retry.test.ts — 重叠派单防御与重试计数离线测试。
 */

import { describe, expect, it } from 'vitest';
import {
  buildTaskFingerprint,
  fingerprintTaskText,
  InMemoryRunningIndex,
  normalizeTaskText,
  overlapKey,
  OverlapGuard,
  RetryTracker,
  shouldRetryOutcome,
  type RunningIndex,
} from '../../src/runner/retry.js';

describe('runner/retry — 任务指纹', () => {
  it('normalizeTaskText：trim + 连续空白折叠', () => {
    expect(normalizeTaskText('  a \n\t b   c ')).toBe('a b c');
  });

  it('指纹确定性 + 归一化等价（空白折叠差异不算新任务）', () => {
    const a = fingerprintTaskText('修复 构建错误');
    expect(a).toBe(fingerprintTaskText('修复 构建错误'));
    expect(a).toBe(fingerprintTaskText('  修复   构建错误 '));
    expect(a).not.toBe(fingerprintTaskText('修复 构建警告'));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it('overlapKey/buildTaskFingerprint 格式：<tag>:<fp>', () => {
    const fingerprint = buildTaskFingerprint('wb-dev', '任务');
    expect(fingerprint.key).toBe(`wb-dev:${fingerprint.fingerprint}`);
    expect(fingerprint.tag).toBe('wb-dev');
    expect(overlapKey('', 'abc')).toBe(':abc');
  });
});

describe('runner/retry — OverlapGuard（同 tag+指纹 running 拒绝并提示）', () => {
  it('首次派单放行并登记（taskId 先 pending，bindTaskId 回填台账 id）', () => {
    const guard = new OverlapGuard(undefined, () => 1000);
    const decision = guard.admit({ tag: 'wb-dev', taskText: '任务A' });
    expect(decision.allowed).toBe(true);
    expect(decision.message).toBeNull();
    const entry = guard.entry('wb-dev', '任务A');
    expect(entry?.taskId).toBe('pending');
    expect(entry?.startedAt).toBe(1000);
    expect(guard.bindTaskId('wb-dev', '任务A', 'hboc_1')).toBe(true);
    expect(guard.entry('wb-dev', '任务A')?.taskId).toBe('hboc_1');
  });

  it('同 tag+同指纹 running → 拒绝并提示（回显占用任务 id）', () => {
    const guard = new OverlapGuard();
    guard.admit({ tag: 'wb-dev', taskText: '任务A', taskId: 'hboc_1' });
    const decision = guard.admit({ tag: 'wb-dev', taskText: '任务A' });
    expect(decision.allowed).toBe(false);
    expect(decision.existingTaskId).toBe('hboc_1');
    expect(decision.message).toContain('重叠派单已拒绝');
    expect(decision.message).toContain('hboc_1');
    expect(decision.message).toContain('oc_tasks');
  });

  it('不同 tag 同文本放行；同 tag 不同文本放行（指纹隔离维度正确）', () => {
    const guard = new OverlapGuard();
    expect(guard.admit({ tag: 'wb-dev', taskText: '任务A' }).allowed).toBe(true);
    expect(guard.admit({ tag: 'audit', taskText: '任务A' }).allowed).toBe(true);
    expect(guard.admit({ tag: 'wb-dev', taskText: '任务B' }).allowed).toBe(true);
  });

  it('release 后可再派（终态结算路径放行）', () => {
    const guard = new OverlapGuard();
    guard.admit({ tag: 'wb-dev', taskText: '任务A', taskId: 'hboc_1' });
    expect(guard.release('wb-dev', '任务A')).toBe(true);
    expect(guard.admit({ tag: 'wb-dev', taskText: '任务A' }).allowed).toBe(true);
    expect(guard.release('wb-dev', '从未派过')).toBe(false);
  });

  it('RunningIndex 可替换（P0-3 tools 层接 ledger 的预留面）', () => {
    const calls: string[] = [];
    const backing = new InMemoryRunningIndex();
    const index: RunningIndex = {
      find: (key) => {
        calls.push(`find:${key}`);
        return backing.find(key);
      },
      add: (entry) => {
        calls.push(`add:${entry.key}`);
        backing.add(entry);
      },
      remove: (key) => {
        calls.push(`remove:${key}`);
        backing.remove(key);
      },
    };
    const guard = new OverlapGuard(index, () => 0);
    const key = overlapKey('t', fingerprintTaskText('x'));
    guard.admit({ tag: 't', taskText: 'x' });
    expect(guard.release('t', 'x')).toBe(true);
    expect(calls).toEqual([`find:${key}`, `add:${key}`, `find:${key}`, `remove:${key}`]);
  });

  it('InMemoryRunningIndex 原语', () => {
    const index = new InMemoryRunningIndex();
    expect(index.find('k')).toBeNull();
    index.add({ key: 'k', tag: 't', fingerprint: 'f', taskId: 'id1', startedAt: 1 });
    expect(index.find('k')?.taskId).toBe('id1');
    index.remove('k');
    expect(index.find('k')).toBeNull();
    index.remove('k');
  });
});

describe('runner/retry — 重试计数', () => {
  it('shouldRetryOutcome：timeout/failed 可重试；success/unknown 不自动重试', () => {
    expect(shouldRetryOutcome('timeout')).toBe(true);
    expect(shouldRetryOutcome('failed')).toBe(true);
    expect(shouldRetryOutcome('success')).toBe(false);
    expect(shouldRetryOutcome('unknown')).toBe(false);
  });

  it('record timeout → 允许重试，nextAttemptAtMs = now + backoff（注入时钟）', () => {
    let now = 10_000;
    const tracker = new RetryTracker({ maxRetries: 2, backoffMs: 5000 }, () => now);
    const decision = tracker.record('hboc_1', 'timeout');
    expect(decision).toMatchObject({ retried: true, attempts: 1, remaining: 1, nextAttemptAtMs: 15_000 });
    now = 20_000;
    expect(tracker.canRetry('hboc_1')).toBe(true);
    const second = tracker.record('hboc_1', 'timeout');
    expect(second).toMatchObject({ retried: true, attempts: 2, remaining: 0, nextAttemptAtMs: 25_000 });
    expect(tracker.canRetry('hboc_1')).toBe(false);
  });

  it('额度用尽 → retried false（转告警与人工，01 §1.4 失败必推）', () => {
    const tracker = new RetryTracker({ maxRetries: 1, backoffMs: 0 }, () => 0);
    expect(tracker.record('hboc_1', 'failed').retried).toBe(true);
    const exhausted = tracker.record('hboc_1', 'failed');
    expect(exhausted.retried).toBe(false);
    expect(exhausted.nextAttemptAtMs).toBeNull();
    expect(exhausted.reason).toContain('额度用尽');
  });

  it('success → 清零计数（下次新任务重新计）', () => {
    const tracker = new RetryTracker({ maxRetries: 1, backoffMs: 0 }, () => 0);
    tracker.record('hboc_1', 'timeout');
    const success = tracker.record('hboc_1', 'success');
    expect(success.retried).toBe(false);
    expect(tracker.attempts('hboc_1')).toBe(0);
    expect(tracker.record('hboc_1', 'timeout').retried).toBe(true);
  });

  it('unknown 终态 → 不自动重试且清零（fail-loud 交人工）', () => {
    const tracker = new RetryTracker({ maxRetries: 3, backoffMs: 0 }, () => 0);
    const decision = tracker.record('hboc_1', 'unknown');
    expect(decision.retried).toBe(false);
    expect(decision.reason).toContain('未知终态');
    expect(tracker.attempts('hboc_1')).toBe(0);
  });

  it('reset 与非法 maxRetries', () => {
    const tracker = new RetryTracker({ maxRetries: 2, backoffMs: 0 }, () => 0);
    tracker.record('k', 'timeout');
    tracker.reset('k');
    expect(tracker.attempts('k')).toBe(0);
    expect(() => new RetryTracker({ maxRetries: -1, backoffMs: 0 })).toThrow();
    expect(() => new RetryTracker({ maxRetries: 1.5, backoffMs: 0 })).toThrow();
  });
});
