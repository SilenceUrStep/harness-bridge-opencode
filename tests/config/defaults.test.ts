import { describe, expect, it } from 'vitest';
import { defaultPluginConfig, dispatchDefaultsFromConfig, expandPath } from '../../src/config/defaults.js';

describe('config/defaults — expandPath 路径 env 化（03 §5.1）', () => {
  it('行首 ~/ 展开', () => {
    expect(expandPath('~/logs/a.log', { home: '/Users/li' })).toBe('/Users/li/logs/a.log');
  });

  it('单独 ~ 展开', () => {
    expect(expandPath('~', { home: '/Users/li' })).toBe('/Users/li');
  });

  it('$VAR 引用展开', () => {
    expect(expandPath('$HB_BASE/logs', { env: { HB_BASE: '/data/hb' } })).toBe('/data/hb/logs');
  });

  it('${VAR} 花括号引用展开', () => {
    expect(expandPath('${HB_BASE}/x', { env: { HB_BASE: '/data' } })).toBe('/data/x');
  });

  it('未定义变量保持原样（宁可漏展开不可瞎猜）', () => {
    expect(expandPath('$HB_UNDEFINED_VAR/logs', { env: {} })).toBe('$HB_UNDEFINED_VAR/logs');
  });

  it('字符串中间的 ~ 不受影响（防误伤文件名）', () => {
    expect(expandPath('a~b/c', { home: '/Users/li' })).toBe('a~b/c');
    expect(expandPath('/tmp/~cache', { home: '/Users/li' })).toBe('/tmp/~cache');
  });

  it('$VAR 与 ~ 可叠加', () => {
    expect(expandPath('~/w/$WS', { home: '/h', env: { WS: 'opencode' } })).toBe('/h/w/opencode');
  });
});

describe('config/defaults — 全局默认与派单默认映射', () => {
  it('defaultPluginConfig 与 validatePluginConfig({}) 等价', () => {
    const cfg = defaultPluginConfig();
    expect(cfg.defaultTimeoutMs).toBe(600000);
    expect(cfg.confirm.default).toBe('auto');
    expect(cfg.opencode.serveUrl).toBe('http://127.0.0.1:4096');
  });

  it('dispatchDefaultsFromConfig 映射三个派单默认（globalWorkspace 做 ~ 展开）', () => {
    const cfg = defaultPluginConfig();
    const defaults = dispatchDefaultsFromConfig(cfg);
    expect(defaults.defaultTimeoutMs).toBe(600000);
    expect(defaults.confirmDefault).toBe('auto');
    expect(defaults.globalWorkspace).toBe(expandPath('~/harness_workspaces/opencode'));
    expect(defaults.globalWorkspace.startsWith('/')).toBe(true);
  });

  it('confirm.default 覆盖传导到 confirmDefault', () => {
    const cfg = defaultPluginConfig();
    cfg.confirm.default = 'required';
    expect(dispatchDefaultsFromConfig(cfg).confirmDefault).toBe('required');
  });
});
