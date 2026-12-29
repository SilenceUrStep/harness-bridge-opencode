/**
 * config/schema.ts — 插件 configSchema 的唯一手写真源（03 §5.1）。
 *
 * 配置键以《技术设计文档》§5.1 为准（dataDir/tagsFile/globalWorkspace/confirm/
 * notifyCommand/statusLineEnabled/dailyReport/opencode.serveUrl+auth/alertRetry/…）；
 * 后续 scripts/gen-manifest.ts 由本文件生成 manifest，防两处漂移。
 *
 * 校验语义（fail-loud）：
 * - 未知字段一律报错（additionalProperties: false，配置键拼错当场暴露）
 * - 缺省字段由 typebox default 填充 → validatePluginConfig({}) 即全默认配置
 * - 凭证不落配置：opencode.auth 为 env: 引用，schema 不接受明文语义
 */

import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

/** 低风险白名单（自动放行），03 §5.1 原单 */
export const DEFAULT_AUTO_ALLOW_LIST = [
  'config.read',
  'status',
  'session.list',
  'session.export',
  'assets.inventory',
  'assets.visibility-check',
  'mcp.probe',
] as const;

const confirmSchema = Type.Object(
  {
    default: Type.Union([Type.Literal('auto'), Type.Literal('required')], {
      default: 'auto',
      description: '全局确认档默认（auto | required）',
    }),
    destructive: Type.Union([Type.Literal('auto'), Type.Literal('required')], {
      default: 'required',
      description: '破坏性操作固定确认档（第 3 层闸门）',
    }),
    autoAllowList: Type.Array(Type.String(), {
      default: [...DEFAULT_AUTO_ALLOW_LIST],
      description: '低风险白名单（自动放行）',
    }),
  },
  { additionalProperties: false, default: {}, description: '确认档三层闸门（03 §6.1）' },
);

const dailyReportSchema = Type.Object(
  {
    enabled: Type.Boolean({ default: true, description: '21:00 日报开关' }),
    hour: Type.Number({ minimum: 0, maximum: 23, default: 21, description: '日报推送小时' }),
  },
  { additionalProperties: false, default: {}, description: '21:00 日报开关' },
);

const samplerSchema = Type.Object(
  {
    enabled: Type.Boolean({ default: false, description: '进程内采样（默认关）' }),
    archiveDays: Type.Number({ minimum: 1, default: 7, description: '采样归档天数' }),
  },
  { additionalProperties: false, default: {} },
);

const opencodeSchema = Type.Object(
  {
    serveUrl: Type.String({ default: 'http://127.0.0.1:4096', description: 'serve HTTP 主通道' }),
    auth: Type.String({
      default: 'env:OPENCODE_SERVER_PASSWORD',
      description: '凭证引用（env: 前缀），不落明文；三级链读取见 03 §5.1',
    }),
    cliTimeoutMs: Type.Number({
      minimum: 1000,
      default: 120000,
      description: 'CLI 兜底通道超时（内网链路慢，禁 30-40s 误杀）',
    }),
  },
  { additionalProperties: false, default: {}, description: '被管对象 opencode（03 §3.1）' },
);

const alertRetrySchema = Type.Object(
  {
    max: Type.Number({ minimum: 0, default: 2, description: '告警送达失败重试次数' }),
    backoffMs: Type.Number({ minimum: 0, default: 5000, description: '重试退避间隔毫秒' }),
  },
  { additionalProperties: false, default: {}, description: '告警送达失败重试' },
);

export const pluginConfigSchema = Type.Object(
  {
    dataDir: Type.String({
      default: '~/.openclaw/harness-bridge-opencode',
      description: '台账/日志/标记落位',
    }),
    tagsFile: Type.String({
      default: '',
      description: '标签登记表路径覆盖（空 = <dataDir>/tags.yaml）',
    }),
    globalWorkspace: Type.String({
      default: '~/harness_workspaces/opencode',
      description: 'cwd 最终兜底',
    }),
    defaultTimeoutMs: Type.Number({
      minimum: 1000,
      default: 600000,
      description: '全局派单超时默认（10m）',
    }),
    confirm: confirmSchema,
    notifyCommand: Type.String({
      default: '',
      description: '完成通知 shell 命令（env 注入 HB_TASK_ID/HB_TAG/…）',
    }),
    successNotifyMinDurationMs: Type.Number({
      minimum: 0,
      default: 60000,
      description: '成功通知的最短耗时阈值（失败必推）',
    }),
    statusLineEnabled: Type.Boolean({ default: true, description: '微信状态行开关' }),
    taskboardFile: Type.String({ default: '~/jarvis/taskboard.md', description: 'taskboard 双源合并' }),
    turnPrepareEnabled: Type.Boolean({ default: true, description: '每回合任务清单注入开关' }),
    dailyReport: dailyReportSchema,
    eventRetentionDays: Type.Number({
      minimum: 1,
      default: 30,
      description: 'task_event 保留天数',
    }),
    sampler: samplerSchema,
    opencode: opencodeSchema,
    alertRetry: alertRetrySchema,
  },
  { additionalProperties: false, description: 'harness-bridge-opencode 插件配置（03 §5.1）' },
);

/** 插件配置（经 validatePluginConfig 校验后字段全量就绪） */
export type PluginConfig = Static<typeof pluginConfigSchema>;

export class ConfigValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`插件配置校验失败（${issues.length} 处）:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

/**
 * 校验 + 缺省填充。raw 允许为部分配置（嵌套对象可整体或部分缺省），
 * 返回字段全量就绪的配置对象（深拷贝，与 schema 缺省值引用隔离）。
 */
export function validatePluginConfig(raw: unknown): PluginConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigValidationError(['(root): 顶层必须是配置对象']);
  }
  const seeded = Value.Default(pluginConfigSchema, Value.Clone(raw) as Record<string, unknown>);
  if (!Value.Check(pluginConfigSchema, seeded)) {
    const issues = [...Value.Errors(pluginConfigSchema, seeded)].map(
      (error) => `${error.path || '(root)'}: ${error.message}`,
    );
    throw new ConfigValidationError(issues);
  }
  return structuredClone(seeded) as PluginConfig;
}
