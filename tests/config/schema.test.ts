import { describe, expect, it } from 'vitest';
import {
  ConfigValidationError,
  DEFAULT_AUTO_ALLOW_LIST,
  pluginConfigSchema,
  validatePluginConfig,
  type PluginConfig,
} from '../../src/config/schema.js';
import { defaultPluginConfig } from '../../src/config/defaults.js';

function expectConfigError(fn: () => unknown): ConfigValidationError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigValidationError);
    return err as ConfigValidationError;
  }
  throw new Error('预期 validatePluginConfig 抛出 ConfigValidationError，但未抛出');
}

describe('config/schema — 全默认填充（对齐 03 §5.1）', () => {
  it('空对象 → 全默认配置', () => {
    const cfg = validatePluginConfig({});
    expect(cfg.dataDir).toBe('~/.openclaw/harness-bridge-opencode');
    expect(cfg.tagsFile).toBe('');
    expect(cfg.globalWorkspace).toBe('~/harness_workspaces/opencode');
    expect(cfg.defaultTimeoutMs).toBe(600000);
    expect(cfg.confirm.default).toBe('auto');
    expect(cfg.confirm.destructive).toBe('required');
    expect(cfg.confirm.autoAllowList).toEqual([...DEFAULT_AUTO_ALLOW_LIST]);
    expect(cfg.notifyCommand).toBe('');
    expect(cfg.successNotifyMinDurationMs).toBe(60000);
    expect(cfg.statusLineEnabled).toBe(true);
    expect(cfg.taskboardFile).toBe('~/jarvis/taskboard.md');
    expect(cfg.turnPrepareEnabled).toBe(true);
    expect(cfg.dailyReport).toEqual({ enabled: true, hour: 21 });
    expect(cfg.eventRetentionDays).toBe(30);
    expect(cfg.sampler).toEqual({ enabled: false, archiveDays: 7 });
    expect(cfg.opencode.serveUrl).toBe('http://127.0.0.1:4096');
    expect(cfg.opencode.auth).toBe('env:OPENCODE_SERVER_PASSWORD');
    expect(cfg.opencode.cliTimeoutMs).toBe(120000);
    expect(cfg.alertRetry).toEqual({ max: 2, backoffMs: 5000 });
  });

  it('嵌套对象部分缺省时逐字段填充默认', () => {
    const cfg = validatePluginConfig({ dailyReport: { enabled: false }, opencode: {} });
    expect(cfg.dailyReport.enabled).toBe(false);
    expect(cfg.dailyReport.hour).toBe(21);
    expect(cfg.opencode.serveUrl).toBe('http://127.0.0.1:4096');
    expect(cfg.opencode.auth).toBe('env:OPENCODE_SERVER_PASSWORD');
  });

  it('显式覆盖生效且不影响其他默认', () => {
    const cfg = validatePluginConfig({
      defaultTimeoutMs: 5000,
      opencode: { serveUrl: 'http://127.0.0.1:9999' },
    });
    expect(cfg.defaultTimeoutMs).toBe(5000);
    expect(cfg.opencode.serveUrl).toBe('http://127.0.0.1:9999');
    expect(cfg.opencode.cliTimeoutMs).toBe(120000);
  });

  it('autoAllowList 可覆盖', () => {
    const cfg = validatePluginConfig({ confirm: { autoAllowList: ['status'] } });
    expect(cfg.confirm.autoAllowList).toEqual(['status']);
    expect(cfg.confirm.default).toBe('auto');
  });
});

describe('config/schema — fail-loud 校验', () => {
  it('未知顶层字段报错（statusLine 键名已被 03 口径 statusLineEnabled 取代）', () => {
    const err = expectConfigError(() => validatePluginConfig({ statusLine: true }));
    expect(err.issues.join('\n')).toContain('statusLine');
  });

  it('未知嵌套字段报错（opencode.baseUrl 不存在于 03 §5.1，应为 serveUrl）', () => {
    const err = expectConfigError(() => validatePluginConfig({ opencode: { baseUrl: 'http://x' } }));
    expect(err.issues.join('\n')).toContain('baseUrl');
  });

  it('类型错误：defaultTimeoutMs 传字符串报错', () => {
    const err = expectConfigError(() => validatePluginConfig({ defaultTimeoutMs: '600000' }));
    expect(err.issues.join('\n')).toContain('defaultTimeoutMs');
  });

  it('范围校验：dailyReport.hour=24 越界报错', () => {
    const err = expectConfigError(() => validatePluginConfig({ dailyReport: { hour: 24 } }));
    expect(err.issues.join('\n')).toContain('hour');
  });

  it('枚举校验：confirm.default 非法值报错', () => {
    const err = expectConfigError(() => validatePluginConfig({ confirm: { default: 'yes' } }));
    expect(err.issues.join('\n')).toContain('confirm');
  });

  it('非对象顶层报错', () => {
    expectConfigError(() => validatePluginConfig([1, 2]));
    expectConfigError(() => validatePluginConfig('config'));
    expectConfigError(() => validatePluginConfig(null));
  });
});

describe('config/schema — 引用隔离', () => {
  it('返回值为深拷贝，修改结果不污染 schema 默认值', () => {
    const a: PluginConfig = validatePluginConfig({});
    a.confirm.autoAllowList.push('injected');
    a.alertRetry.max = 99;
    const b = defaultPluginConfig();
    expect(b.confirm.autoAllowList).not.toContain('injected');
    expect(b.alertRetry.max).toBe(2);
  });

  it('schema 导出可用于后续 gen-manifest 生成（对象形态健全）', () => {
    expect(pluginConfigSchema.type).toBe('object');
    expect(Object.keys(pluginConfigSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['dataDir', 'tagsFile', 'globalWorkspace', 'confirm', 'opencode', 'alertRetry']),
    );
  });
});
