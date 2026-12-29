import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_TAGS,
  parseTagRegistry,
  parseTimeoutMs,
  TagSchemaError,
  loadTagRegistry,
  type DispatchDefaults,
} from '../../src/config/tags.js';
import type { TagSpec } from '../../src/core/types.js';

/** 03 §4.1 示例原文 */
const EXAMPLE_YAML = `version: 1
tags:
  wb-dev:
    description: 开发工作台编码任务
    cwd: ~/knowledgebase/dev-workbench
    timeout: 30m
    model: tencenttokenplan/glm-5.3-flash
    agent: coder
    confirm: auto
    env: {}
defaults:
  timeout: 10m
  confirm: auto
`;

const GLOBAL_DEFAULTS: DispatchDefaults = {
  globalWorkspace: '/g/workspace',
  defaultTimeoutMs: 600000,
  confirmDefault: 'auto',
};

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.pop() ?? []) rmSync(dir, { recursive: true, force: true });
});

function expectTagError(yaml: string): TagSchemaError {
  try {
    parseTagRegistry(yaml);
  } catch (err) {
    expect(err).toBeInstanceOf(TagSchemaError);
    return err as TagSchemaError;
  }
  throw new Error('预期抛出 TagSchemaError，但未抛出');
}

describe('config/tags — 解析与折叠（03 §4.1 示例）', () => {
  it('示例登记表完整解析', () => {
    const registry = parseTagRegistry(EXAMPLE_YAML);
    expect(registry.size).toBe(1);
    const spec: TagSpec | undefined = registry.get('wb-dev');
    expect(spec).toBeDefined();
    expect(spec?.description).toBe('开发工作台编码任务');
    expect(spec?.cwd).toBe('~/knowledgebase/dev-workbench');
    expect(spec?.timeoutMs).toBe(30 * 60_000);
    expect(spec?.model).toBe('tencenttokenplan/glm-5.3-flash');
    expect(spec?.agent).toBe('coder');
    expect(spec?.confirm).toBe('auto');
    expect(spec?.env).toEqual({});
    expect(spec?.inheritCwd).toBe(false);
  });

  it('标签缺省字段折叠文件级 defaults（10m → 600000ms）', () => {
    const registry = parseTagRegistry(`version: 1
tags:
  audit:
    cwd: ~/w
defaults:
  timeout: 10m
  confirm: auto
`);
    const spec = registry.get('audit');
    expect(spec?.timeoutMs).toBe(600000);
    expect(spec?.confirm).toBe('auto');
    expect(registry.defaults.timeoutMs).toBe(600000);
  });

  it('defaults.model/agent 折叠进标签', () => {
    const registry = parseTagRegistry(`version: 1
tags:
  audit:
    cwd: ~/w
defaults:
  model: m1
  agent: coder
`);
    expect(registry.get('audit')?.model).toBe('m1');
    expect(registry.get('audit')?.agent).toBe('coder');
  });

  it('agent: null 为通用人格（显式清空 defaults）', () => {
    const registry = parseTagRegistry(`version: 1
tags:
  free:
    cwd: ~/w
    agent: null
defaults:
  agent: coder
`);
    expect(registry.get('free')?.agent).toBeNull();
  });

  it('defaults.cwd 为标签提供 cwd 来源', () => {
    const registry = parseTagRegistry(`version: 1
tags:
  from-default:
    timeout: 20m
defaults:
  cwd: /base/ws
`);
    expect(registry.get('from-default')?.cwd).toBe('/base/ws');
    expect(registry.get('from-default')?.inheritCwd).toBe(false);
  });

  it('inherit: global 解析为继承 globalWorkspace', () => {
    const registry = parseTagRegistry(`version: 1
tags:
  follow-global:
    inherit: global
    timeout: 15m
`);
    const spec = registry.get('follow-global');
    expect(spec?.cwd).toBeNull();
    expect(spec?.inheritCwd).toBe(true);
  });

  it('registry.resolve 便捷入口：显式 > 标签 > 全局', () => {
    const registry = parseTagRegistry(EXAMPLE_YAML);
    const base = registry.resolve('wb-dev', GLOBAL_DEFAULTS);
    expect(base.cwd).toBe('~/knowledgebase/dev-workbench');
    expect(base.timeoutMs).toBe(30 * 60_000);
    expect(base.fallbackCwd).toBe(false);

    const overridden = registry.resolve('wb-dev', GLOBAL_DEFAULTS, {
      cwd: '/explicit/ws',
      timeoutMs: 999,
      confirm: 'required',
    });
    expect(overridden.cwd).toBe('/explicit/ws');
    expect(overridden.timeoutMs).toBe(999);
    expect(overridden.confirm).toBe('required');
  });

  it('registry.resolve 未知标签报 UnknownTagError 并列出可用标签', () => {
    const registry = parseTagRegistry(EXAMPLE_YAML);
    expect(() => registry.resolve('nope', GLOBAL_DEFAULTS)).toThrow(/wb-dev/);
  });

  it('loadTagRegistry 从临时 YAML 文件加载', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hboc-tags-'));
    tmpDirs.push([dir]);
    const file = join(dir, 'tags.yaml');
    writeFileSync(file, EXAMPLE_YAML, 'utf8');
    const registry = loadTagRegistry(file);
    expect(registry.names()).toEqual(['wb-dev']);
  });
});

describe('config/tags — timeout 解析（03 §4.1：失败即报错，不静默取默认）', () => {
  it('支持 30m/1h/2s/500ms/1d/纯毫秒', () => {
    expect(parseTimeoutMs('30m', 't')).toBe(1_800_000);
    expect(parseTimeoutMs('1h', 't')).toBe(3_600_000);
    expect(parseTimeoutMs('2s', 't')).toBe(2_000);
    expect(parseTimeoutMs('500ms', 't')).toBe(500);
    expect(parseTimeoutMs('1d', 't')).toBe(86_400_000);
    expect(parseTimeoutMs('12345', 't')).toBe(12_345);
    expect(parseTimeoutMs(600000, 't')).toBe(600000);
  });

  it('非法值报错：乱后缀 / 非数 / 零值', () => {
    expect(() => parseTimeoutMs('30x', 't')).toThrow(TagSchemaError);
    expect(() => parseTimeoutMs('abc', 't')).toThrow(TagSchemaError);
    expect(() => parseTimeoutMs('0m', 't')).toThrow(TagSchemaError);
    expect(() => parseTimeoutMs(-5, 't')).toThrow(TagSchemaError);
    expect(() => parseTimeoutMs(true, 't')).toThrow(TagSchemaError);
  });

  it('标签 timeout 解析失败整表报错且不落默认', () => {
    const err = expectTagError(`version: 1
tags:
  bad:
    cwd: ~/w
    timeout: 30x
`);
    expect(err.issues.join('\n')).toContain('timeout');
  });
});

describe('config/tags — 校验规则（03 §4.1 / 01 §5 防鸡肋纪律）', () => {
  it('未知顶层字段报错', () => {
    const err = expectTagError(`version: 1
extra: true
tags:
  a:
    cwd: ~/w
`);
    expect(err.issues.join('\n')).toContain('extra');
  });

  it('未知标签字段报错', () => {
    const err = expectTagError(`version: 1
tags:
  a:
    cwd: ~/w
    workdir: ~/x
`);
    expect(err.issues.join('\n')).toContain('workdir');
  });

  it('defaults 未知字段报错', () => {
    const err = expectTagError(`version: 1
tags:
  a:
    cwd: ~/w
defaults:
  unknown-key: 1
`);
    expect(err.issues.join('\n')).toContain('unknown-key');
  });

  it('version 缺失或非 1 报错', () => {
    expect(expectTagError('tags: {}\n').issues.join('\n')).toContain('version');
    expect(expectTagError('version: 2\ntags: {}\n').issues.join('\n')).toContain('version');
  });

  it('标签名不符合 [a-z0-9-]{2,32} 报错', () => {
    const err = expectTagError(`version: 1
tags:
  WB_Dev:
    cwd: ~/w
`);
    expect(err.issues.join('\n')).toContain('WB_Dev');

    const tooShort = expectTagError(`version: 1
tags:
  a:
    cwd: ~/w
`);
    expect(tooShort.issues.join('\n')).toContain('a');
  });

  it(`标签总数超过上限 ${MAX_TAGS} 报错`, () => {
    const tags = Array.from({ length: MAX_TAGS + 1 }, (_, i) => `  tag-${i}:\n    cwd: ~/w-${i}`).join('\n');
    const err = expectTagError(`version: 1\ntags:\n${tags}\n`);
    expect(err.issues.join('\n')).toContain('上限');
  });

  it('未绑定 cwd 且无 inherit 且 defaults.cwd 缺失报错', () => {
    const err = expectTagError(`version: 1
tags:
  loose:
    timeout: 5m
`);
    expect(err.issues.join('\n')).toContain('cwd');
  });

  it('cwd 与 inherit: global 并存冲突报错', () => {
    const err = expectTagError(`version: 1
tags:
  confused:
    cwd: ~/w
    inherit: global
`);
    expect(err.issues.join('\n')).toContain('冲突');
  });

  it('inherit 非 global 值报错', () => {
    const err = expectTagError(`version: 1
tags:
  weird:
    inherit: workspace
`);
    expect(err.issues.join('\n')).toContain('inherit');
  });

  it('confirm 非法值报错', () => {
    const err = expectTagError(`version: 1
tags:
  a:
    cwd: ~/w
    confirm: maybe
`);
    expect(err.issues.join('\n')).toContain('confirm');
  });

  it('agent 非字符串引用报错', () => {
    const err = expectTagError(`version: 1
tags:
  a:
    cwd: ~/w
    agent: 123
`);
    expect(err.issues.join('\n')).toContain('agent');
  });

  it('env 值非字符串报错', () => {
    const err = expectTagError(`version: 1
tags:
  a:
    cwd: ~/w
    env:
      NUM: 42
`);
    expect(err.issues.join('\n')).toContain('NUM');
  });

  it('与 defaults 完全同值（无行为差异）报错', () => {
    const err = expectTagError(`version: 1
tags:
  clone:
    cwd: /base/ws
    timeout: 10m
    confirm: auto
    agent: coder
defaults:
  cwd: /base/ws
  timeout: 10m
  confirm: auto
  agent: coder
`);
    expect(err.issues.join('\n')).toContain('行为差异');
  });

  it('YAML 语法错误报 TagSchemaError', () => {
    expect(() => parseTagRegistry('tags: [::broken')).toThrow(TagSchemaError);
  });

  it('一次汇报全部问题', () => {
    const err = expectTagError(`version: 3
tags:
  BAD:
    cwd: ~/w
    mystery: 1
`);
    const joined = err.issues.join('\n');
    expect(err.issues.length).toBeGreaterThanOrEqual(3);
    expect(joined).toContain('version');
    expect(joined).toContain('BAD');
    expect(joined).toContain('mystery');
  });
});
