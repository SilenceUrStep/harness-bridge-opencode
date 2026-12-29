/**
 * tests/runner/acp-spawn.test.ts — ACP spawn 计划组装纯函数离线测试。
 */

import { describe, expect, it } from 'vitest';
import { buildAcpSpawnPlan, SpawnPlanError } from '../../src/runner/acp-spawn.js';
import type { ResolvedDispatch } from '../../src/core/types.js';

function makeResolved(overrides: Partial<ResolvedDispatch> = {}): ResolvedDispatch {
  return {
    tag: 'wb-dev',
    cwd: '~/knowledgebase/dev-workbench',
    timeoutMs: 30 * 60_000,
    model: 'tencenttokenplan/glm-5.3-flash',
    agent: 'coder',
    confirm: 'auto',
    env: {},
    fallbackCwd: false,
    ...overrides,
  };
}

describe('runner/acp-spawn — thinShell 计划组装', () => {
  it('完整计划形状（任务书口径：runtime/agentId/cwd/label/runTimeoutSeconds/taskText）', () => {
    const plan = buildAcpSpawnPlan(makeResolved(), '实现 P0-2 交互层');
    expect(plan).toStrictEqual({
      runtime: 'acp',
      agentId: 'coder',
      cwd: '~/knowledgebase/dev-workbench',
      label: 'hboc:wb-dev',
      runTimeoutSeconds: 1800,
      taskText: '实现 P0-2 交互层',
    });
    expect('resumeSessionId' in plan).toBe(false);
  });

  it('timeoutMs → runTimeoutSeconds（秒换算四舍五入 + 下限 1）', () => {
    expect(buildAcpSpawnPlan(makeResolved({ timeoutMs: 30 * 60_000 }), 't').runTimeoutSeconds).toBe(1800);
    expect(buildAcpSpawnPlan(makeResolved({ timeoutMs: 1500 }), 't').runTimeoutSeconds).toBe(2);
    expect(buildAcpSpawnPlan(makeResolved({ timeoutMs: 1000 }), 't').runTimeoutSeconds).toBe(1);
  });

  it('agent=null 通用人格 → agentId null（宿主默认）', () => {
    expect(buildAcpSpawnPlan(makeResolved({ agent: null }), 't').agentId).toBeNull();
    expect(buildAcpSpawnPlan(makeResolved({ agent: '  ' }), 't').agentId).toBeNull();
  });

  it('显式 label 覆盖默认 hboc:<tag>；无标签任务默认 hboc:notag', () => {
    expect(buildAcpSpawnPlan(makeResolved(), 't', { label: '自定义标签' }).label).toBe('自定义标签');
    expect(buildAcpSpawnPlan(makeResolved({ tag: '' }), 't').label).toBe('hboc:notag');
  });

  it('resumeSessionId 有则进计划（断点续接），空串则字段缺席', () => {
    const withResume = buildAcpSpawnPlan(makeResolved(), 't', { resumeSessionId: 'ses-1' });
    expect(withResume.resumeSessionId).toBe('ses-1');
    const withoutResume = buildAcpSpawnPlan(makeResolved(), 't', { resumeSessionId: '  ' });
    expect('resumeSessionId' in withoutResume).toBe(false);
  });

  it('taskText 去首尾空白后进计划；空白任务书 → SpawnPlanError（拒绝空任务）', () => {
    expect(buildAcpSpawnPlan(makeResolved(), '  内容  ').taskText).toBe('内容');
    expect(() => buildAcpSpawnPlan(makeResolved(), '')).toThrow(SpawnPlanError);
    expect(() => buildAcpSpawnPlan(makeResolved(), '   \n\t ')).toThrow(SpawnPlanError);
    try {
      buildAcpSpawnPlan(makeResolved(), '');
      throw new Error('unreachable');
    } catch (err) {
      expect((err as SpawnPlanError).field).toBe('taskText');
    }
  });

  it('空 cwd → SpawnPlanError（防御性校验，tag-resolver 产物应非空）', () => {
    expect(() => buildAcpSpawnPlan(makeResolved({ cwd: '' }), 't')).toThrow(SpawnPlanError);
  });

  it('timeout 非法（<1000ms / 非数值）→ SpawnPlanError', () => {
    expect(() => buildAcpSpawnPlan(makeResolved({ timeoutMs: 999 }), 't')).toThrow(SpawnPlanError);
    expect(() => buildAcpSpawnPlan(makeResolved({ timeoutMs: Number.NaN }), 't')).toThrow(SpawnPlanError);
  });

  it('显式空白 label → SpawnPlanError', () => {
    expect(() => buildAcpSpawnPlan(makeResolved(), 't', { label: '  ' })).toThrow(/label/);
  });

  it('model/confirm/env 不进计划（形状以任务书为准）', () => {
    const plan = buildAcpSpawnPlan(makeResolved(), 't');
    expect(Object.keys(plan).sort()).toEqual(['agentId', 'cwd', 'label', 'runTimeoutSeconds', 'runtime', 'taskText']);
  });
});
