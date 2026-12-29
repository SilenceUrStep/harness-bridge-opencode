import { describe, expect, it } from 'vitest';
import {
  mergeDispatchParams,
  TagResolver,
  UnknownTagError,
} from '../../src/core/tag-resolver.js';
import type { DispatchDefaults, TagLookup, TagSpec } from '../../src/core/types.js';

const DEFAULTS: DispatchDefaults = {
  globalWorkspace: '/g/workspace',
  defaultTimeoutMs: 600000,
  confirmDefault: 'auto',
};

function makeSpec(overrides: Partial<TagSpec> = {}): TagSpec {
  return {
    name: 'wb-dev',
    description: '开发工作台编码任务',
    cwd: '~/knowledgebase/dev-workbench',
    inheritCwd: false,
    timeoutMs: 30 * 60_000,
    model: 'tencenttokenplan/glm-5.3-flash',
    agent: 'coder',
    confirm: 'auto',
    env: {},
    ...overrides,
  };
}

function makeLookup(specs: TagSpec[]): TagLookup {
  const map = new Map(specs.map((s) => [s.name, s]));
  return {
    get: (tag: string) => map.get(tag),
    names: () => [...map.keys()],
  };
}

describe('core/tag-resolver — 三级合并（显式 > 标签 > 全局）', () => {
  it('完整标签解析（03 §4.1 示例语义）', () => {
    const resolved = mergeDispatchParams(undefined, makeSpec(), DEFAULTS);
    expect(resolved).toEqual({
      tag: 'wb-dev',
      cwd: '~/knowledgebase/dev-workbench',
      timeoutMs: 30 * 60_000,
      model: 'tencenttokenplan/glm-5.3-flash',
      agent: 'coder',
      confirm: 'auto',
      env: {},
      fallbackCwd: false,
    });
  });

  it('timeoutMs 三级链：显式 > 标签 > 全局', () => {
    expect(mergeDispatchParams({ timeoutMs: 999 }, makeSpec(), DEFAULTS).timeoutMs).toBe(999);
    expect(mergeDispatchParams(undefined, makeSpec({ timeoutMs: null }), DEFAULTS).timeoutMs).toBe(600000);
    expect(mergeDispatchParams(undefined, null, DEFAULTS).timeoutMs).toBe(600000);
  });

  it('confirm 三级链：显式 > 标签 > 全局默认', () => {
    expect(mergeDispatchParams({ confirm: 'required' }, makeSpec(), DEFAULTS).confirm).toBe('required');
    expect(mergeDispatchParams(undefined, makeSpec({ confirm: 'required' }), DEFAULTS).confirm).toBe('required');
    expect(mergeDispatchParams(undefined, makeSpec({ confirm: null }), DEFAULTS).confirm).toBe('auto');
    expect(mergeDispatchParams(undefined, null, { ...DEFAULTS, confirmDefault: 'required' }).confirm).toBe('required');
  });

  it('cwd 三级链与 fallbackCwd 标注', () => {
    // 标签有 cwd → 用标签值，非兜底
    expect(mergeDispatchParams(undefined, makeSpec(), DEFAULTS).fallbackCwd).toBe(false);
    // 显式 cwd 覆盖标签
    expect(mergeDispatchParams({ cwd: '/explicit/ws' }, makeSpec(), DEFAULTS).cwd).toBe('/explicit/ws');
    // 标签无 cwd + 显式未传 → globalWorkspace 兜底并标注（01 §1.1）
    const fallback = mergeDispatchParams(undefined, makeSpec({ cwd: null }), DEFAULTS);
    expect(fallback.cwd).toBe('/g/workspace');
    expect(fallback.fallbackCwd).toBe(true);
  });

  it('inheritCwd → globalWorkspace 且属有意选择（fallbackCwd=false）', () => {
    const resolved = mergeDispatchParams(undefined, makeSpec({ cwd: null, inheritCwd: true }), DEFAULTS);
    expect(resolved.cwd).toBe('/g/workspace');
    expect(resolved.fallbackCwd).toBe(false);
  });

  it('显式 agent: null 清空标签 agent（通用人格）；undefined 沿用标签', () => {
    expect(mergeDispatchParams({ agent: null }, makeSpec(), DEFAULTS).agent).toBeNull();
    expect(mergeDispatchParams(undefined, makeSpec(), DEFAULTS).agent).toBe('coder');
    expect(mergeDispatchParams(undefined, makeSpec({ agent: null }), DEFAULTS).agent).toBeNull();
  });

  it('model：显式 > 标签 > null（= opencode 全局默认）', () => {
    expect(mergeDispatchParams({ model: 'm2' }, makeSpec(), DEFAULTS).model).toBe('m2');
    expect(mergeDispatchParams(undefined, makeSpec({ model: null }), DEFAULTS).model).toBeNull();
  });

  it('env 浅合并：同键显式覆盖，异键保留', () => {
    const resolved = mergeDispatchParams(
      { env: { HB_TAG: 'override', EXTRA: '1' } },
      makeSpec({ env: { HB_TAG: 'from-tag', MODE: 'strict' } }),
      DEFAULTS,
    );
    expect(resolved.env).toEqual({ HB_TAG: 'override', MODE: 'strict', EXTRA: '1' });
  });
});

describe('core/tag-resolver — TagResolver 与未知标签', () => {
  it('resolve 走三级合并', () => {
    const resolver = new TagResolver(makeLookup([makeSpec(), makeSpec({ name: 'wb-test' })]), DEFAULTS);
    const resolved = resolver.resolve('wb-test', { timeoutMs: 5 });
    expect(resolved.tag).toBe('wb-test');
    expect(resolved.timeoutMs).toBe(5);
    expect(resolved.cwd).toBe('~/knowledgebase/dev-workbench');
  });

  it('未知标签显性报错并列出可用标签（01 §1.1：不静默兜底）', () => {
    const resolver = new TagResolver(makeLookup([makeSpec(), makeSpec({ name: 'audit' })]), DEFAULTS);
    try {
      resolver.resolve('no-such-tag');
      throw new Error('预期抛出 UnknownTagError，但未抛出');
    } catch (err) {
      expect(err).toBeInstanceOf(UnknownTagError);
      const unknown = err as UnknownTagError;
      expect(unknown.tag).toBe('no-such-tag');
      expect(unknown.available).toEqual(['wb-dev', 'audit']);
      expect(unknown.message).toContain('wb-dev');
      expect(unknown.message).toContain('audit');
    }
  });

  it('空标签表报错信息为「无」', () => {
    const resolver = new TagResolver(makeLookup([]), DEFAULTS);
    try {
      resolver.resolve('anything');
      throw new Error('预期抛出 UnknownTagError，但未抛出');
    } catch (err) {
      expect((err as UnknownTagError).message).toContain('无');
    }
  });
});
