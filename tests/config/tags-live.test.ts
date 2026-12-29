import { describe, expect, it } from 'vitest';
import { loadTagRegistry } from '../../src/config/tags.js';

const GLOBAL_DEFAULTS = { globalWorkspace: '/g/ws', defaultTimeoutMs: 600000, confirmDefault: 'auto' } as const;

describe('运行时 tags.yaml 正式登记表（P1-2）', () => {
  it('加载 ~/.openclaw/harness-bridge-opencode/tags.yaml：4 标签全解析', () => {
    const r = loadTagRegistry('/Users/liguanhua/.openclaw/harness-bridge-opencode/tags.yaml');
    expect(r.names().sort()).toEqual(['audit', 'prod-ops', 'wb-dev', 'wb-test']);
  });
  it('resolve wb-dev：标签默认生效（cwd/agent），显式 timeout 覆盖', () => {
    const r = loadTagRegistry('/Users/liguanhua/.openclaw/harness-bridge-opencode/tags.yaml');
    const byTag = r.resolve('wb-dev', GLOBAL_DEFAULTS);
    expect(byTag.cwd).toContain('dev-workbench');
    expect(byTag.agent).toBe('coder');
    expect(byTag.timeoutMs).toBe(1_800_000); // 30m
    const withExplicit = r.resolve('wb-dev', GLOBAL_DEFAULTS, { timeoutMs: 60000 });
    expect(withExplicit.timeoutMs).toBe(60000);
  });
  it('resolve prod-ops confirm=required；未知标签显性报错并列出可用标签', () => {
    const r = loadTagRegistry('/Users/liguanhua/.openclaw/harness-bridge-opencode/tags.yaml');
    expect(r.resolve('prod-ops', GLOBAL_DEFAULTS).confirm).toBe('required');
    expect(() => r.resolve('nope', GLOBAL_DEFAULTS)).toThrow(/nope/);
  });
});
