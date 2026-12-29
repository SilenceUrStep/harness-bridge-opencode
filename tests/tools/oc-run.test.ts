/**
 * tests/tools/oc-run.test.ts — oc_run 派单流程离线单测（真实 Ledger @ 临时目录，零网络）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ocRunExecute } from '../../src/tools/oc-run.js';
import { UnknownTagError } from '../../src/core/tag-resolver.js';
import { SpawnPlanError } from '../../src/runner/acp-spawn.js';
import { makeTestRuntime, TEST_TAGS_YAML, TEST_DEFAULTS, type TestRuntime } from './helpers.js';
import { parseTagRegistry } from '../../src/config/tags.js';

let env: TestRuntime;
let clock: number;

beforeEach(() => {
  clock = 1_700_000_000_000;
  env = makeTestRuntime({ now: () => clock });
});
afterEach(() => {
  env.ledger.close();
});

describe('oc_run 输入校验（fail-loud）', () => {
  it('空任务书拒绝派单并显性报错', async () => {
    const result = await ocRunExecute(env.deps, { task: '   ' }, {});
    expect('error' in result && result.error).toContain('任务书文本为空');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('未知标签显性报错并列出可用标签（不静默兜底）', async () => {
    const result = await ocRunExecute(env.deps, { task: '做点事', tag: 'no-such-tag' }, {});
    expect('error' in result && result.error).toContain('no-such-tag');
    expect('availableTags' in result && result.availableTags).toContain('wb-dev');
    expect(env.ledger.listTasks({}).length).toBe(0);
  });

  it('UnknownTagError 语义：availableTags 为登记表全部标签', async () => {
    const result = await ocRunExecute(env.deps, { task: 'x', tag: 'wrong' }, {});
    const tags = 'availableTags' in result ? result.availableTags : [];
    expect(tags).toEqual(expect.arrayContaining(['wb-dev', 'prod-ops']));
  });
});

describe('oc_run 正常派单（三级合并 + spawn 计划 + 台账）', () => {
  it('带标签派单：标签默认生效，台账落 running + spawned 事件', async () => {
    const result = await ocRunExecute(env.deps, { task: '重构登录模块' }, {});
    if (!('spawnPlan' in result) || result.spawnPlan === null) throw new Error('应返回 spawnPlan');
    expect(result.status).toBe('running');
    expect(result.tag).toBe('');
    expect(result.cwd).toBe('/tmp/global-ws');
    expect(result.cwdFallback).toBe(true); // 无标签无显式 cwd → globalWorkspace 兜底标注
    expect(result.spawnPlan.runtime).toBe('acp');
    expect(result.spawnPlan.cwd).toBe('/tmp/global-ws');
    expect(result.spawnPlan.taskText).toBe('重构登录模块');
    expect(result.timeoutMs).toBe(600_000);

    const recs = env.ledger.listTasks({ status: 'running' });
    expect(recs.length).toBe(1);
    expect(recs[0]?.source).toBe('acp');
    expect(recs[0]?.startedAt).toBe(clock);
    expect(recs[0]?.meta?.['fingerprint']).toBeTypeOf('string');
    expect(recs[0]?.id).toBe(result.taskId);
    const events = env.ledger.listEvents(result.taskId);
    expect(events.some((e) => e.kind === 'spawned')).toBe(true);
  });

  it('标签默认全部生效（wb-dev：cwd/agent/timeout/model）', async () => {
    const result = await ocRunExecute(env.deps, { task: '写个脚本', tag: 'wb-dev' }, {});
    if (!('spawnPlan' in result) || result.spawnPlan === null) throw new Error('应返回 spawnPlan');
    expect(result.tag).toBe('wb-dev');
    expect(result.cwd).toBe('/tmp/wb-dev');
    expect(result.cwdFallback).toBe(false); // 标签 cwd 非兜底
    expect(result.timeoutMs).toBe(30 * 60_000);
    expect(result.spawnPlan.agentId).toBe('coder');
    expect(result.spawnPlan.label).toContain('wb-dev');
  });

  it('显式参数优先级最高（cwd/agent/timeoutMs 覆盖标签）', async () => {
    const result = await ocRunExecute(
      env.deps,
      { task: '专项任务', tag: 'wb-dev', cwd: '/explicit/dir', agent: 'reviewer', timeoutMs: 45_000 },
      {},
    );
    if (!('spawnPlan' in result) || result.spawnPlan === null) throw new Error('应返回 spawnPlan');
    expect(result.cwd).toBe('/explicit/dir');
    expect(result.spawnPlan.agentId).toBe('reviewer');
    expect(result.spawnPlan.runTimeoutSeconds).toBe(45);
    expect(result.spawnPlan.cwd).toBe('/explicit/dir');
  });

  it('cwd 兜底时 notes 标注兜底目录（01 §1.1）', async () => {
    const result = await ocRunExecute(env.deps, { task: '兜底任务' }, {});
    expect(result.cwdFallback).toBe(true);
    expect(result.notes.join(' ')).toContain('globalWorkspace');
  });

  it('参数快照与指纹进台账 meta（任务书只存单行摘要）', async () => {
    const result = await ocRunExecute(env.deps, { task: '多行\n任务书\t全文', tag: 'wb-dev' }, {});
    const rec = env.ledger.getTask(result.taskId);
    expect(rec?.title).not.toContain('\n');
    expect(rec?.meta?.['paramsSnapshot']).toMatchObject({ tag: 'wb-dev' });
    expect(rec?.meta?.['timeoutMs']).toBe(30 * 60_000);
  });
});

describe('oc_run 确认档闸门（pending-confirm 落卡）', () => {
  it('required 标签 → pending-confirm 任务 + confirm 事件，无 spawnPlan', async () => {
    const result = await ocRunExecute(env.deps, { task: '生产变更', tag: 'prod-ops' }, {});
    expect(result.status).toBe('pending-confirm');
    expect(result.spawnPlan).toBeNull();
    expect(result.confirmRequest?.reason).toBe('tag-policy');
    const rec = env.ledger.getTask(result.taskId);
    expect(rec?.status).toBe('pending-confirm');
    const events = env.ledger.listEvents(result.taskId);
    expect(events.some((e) => e.kind === 'confirm')).toBe(true);
    expect(env.ledger.listTasks({ status: 'running' }).length).toBe(0);
  });

  it('pending-confirm 不占 running 指纹位：同任务可再次派单', async () => {
    const first = await ocRunExecute(env.deps, { task: '生产变更', tag: 'prod-ops' }, {});
    expect(first.status).toBe('pending-confirm');
    const second = await ocRunExecute(env.deps, { task: '生产变更', tag: 'prod-ops' }, {});
    expect('error' in second).toBe(false);
    expect(second.status).toBe('pending-confirm');
    expect(second.taskId).not.toBe(first.taskId);
  });

  it('显式 confirm:auto 可压过标签 required（显式优先级最高）', async () => {
    const result = await ocRunExecute(env.deps, { task: '生产变更', tag: 'prod-ops', confirm: 'auto' }, {});
    expect(result.status).toBe('running');
    expect('spawnPlan' in result && result.spawnPlan).not.toBeNull();
  });
});

describe('oc_run 同任务重叠防御（OverlapGuard）', () => {
  it('同 tag+指纹 running 中 → 拒绝并回显 existingTaskId', async () => {
    const first = await ocRunExecute(env.deps, { task: '同一份任务书', tag: 'wb-dev' }, {});
    expect(first.status).toBe('running');
    const second = await ocRunExecute(env.deps, { task: '同一份任务书', tag: 'wb-dev' }, {});
    expect('error' in second && second.error).toContain('重叠');
    expect('existingTaskId' in second && second.existingTaskId).toBe(first.taskId);
    expect(env.ledger.listTasks({ status: 'running' }).length).toBe(1);
  });

  it('不同任务书不互斥；无标签任务按空 tag 分指纹位', async () => {
    await ocRunExecute(env.deps, { task: '任务 A' }, {});
    const other = await ocRunExecute(env.deps, { task: '任务 B' }, {});
    expect('error' in other).toBe(false);
    expect(env.ledger.listTasks({ status: 'running' }).length).toBe(2);
  });
});

describe('oc_run 失败路径回收（fail-loud 不留指纹残卡）', () => {
  it('cwd 解析为空串（globalWorkspace 缺配且无标签）→ SpawnPlanError 显性报错且不留 running 记录', async () => {
    const bare = makeTestRuntime({
      now: () => clock,
      dispatchDefaults: { globalWorkspace: '' },
    });
    try {
      const result = await ocRunExecute(bare.deps, { task: '会失败的任务' }, {});
      expect('error' in result && result.error).toContain('cwd');
      expect(bare.ledger.listTasks({ status: 'running' }).length).toBe(0);
      // 指纹位已回收：修复 cwd 后同任务可再次派单
      const retry = await ocRunExecute(bare.deps, { task: '会失败的任务', cwd: '/now/fine' }, {});
      expect('error' in retry).toBe(false);
    } finally {
      bare.ledger.close();
    }
  });

  it('SpawnPlanError 语义：防御性校验字段标注', () => {
    const err = new SpawnPlanError('timeoutMs', '非法超时');
    expect(err.field).toBe('timeoutMs');
    expect(err.name).toBe('SpawnPlanError');
  });

  it('默认三级合并产物恒有 cwd（globalWorkspace 兜底保证 spawn 计划可组装）', () => {
    const registry = parseTagRegistry(TEST_TAGS_YAML);
    expect(registry.resolve('wb-dev')).not.toBeNull();
    expect(TEST_DEFAULTS.globalWorkspace).not.toBe('');
  });
});
