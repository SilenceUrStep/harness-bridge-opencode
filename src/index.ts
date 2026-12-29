/**
 * harness-bridge-opencode — 插件入口（P0-3 完整装配）。
 *
 * 装配面（旧仓 defineToolPlugin + definePluginEntry 双层形状，代码全新写）：
 * 1. 工具注册——P0 三工具 oc_run / oc_tasks / oc_status（定义在 src/tools/，
 *    manifest contracts.tools 只声明工具名字符串数组，清单一致性由单测门禁）
 * 2. 配置接线——configSchema（复用 config/schema.ts typebox 唯一手写真源），
 *    validatePluginConfig 校验 + 缺省填充（fail-loud）
 * 3. 数据目录初始化——dataDir（~/$VAR 展开）→ ledger.db（SQLite WAL）+ tags.yaml
 *    登记表加载（缺失 fail-open 启动、用到时显性报错）
 * 4. 钩子接线——agent_turn_prepare / message_sending / subagent_spawned·progress·ended，
 *    全部 fail-open（任何异常不阻断消息发送/回合开始）
 * 5. 观测与兜底——告警（失败必推/重试/落盘补发）、lost-sweep 启动扫描一次
 *    （定时器挂载留 P0-4）、gateway_stop 释放台账句柄
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildJsonPluginConfigSchema,
  definePluginEntry,
} from 'openclaw/plugin-sdk/core';
import {
  defineToolPlugin,
  getToolPluginMetadata,
} from 'openclaw/plugin-sdk/tool-plugin';
import { expandPath, dispatchDefaultsFromConfig } from './config/defaults.js';
import { validatePluginConfig, pluginConfigSchema, type PluginConfig } from './config/schema.js';
import { TagRegistry, loadTagRegistry, type TagFileDefaults } from './config/tags.js';
import { Ledger } from './core/ledger.js';
import { TagResolver } from './core/tag-resolver.js';
import { ConfirmGate } from './core/confirm-gate.js';
import type { TaskRecord } from './core/types.js';
import { OverlapGuard } from './runner/retry.js';
import { OpencodeClient, DEFAULT_REQUEST_TIMEOUT_MS } from './opencode/client.js';
import { runCli as runCliImpl } from './opencode/cli.js';
import { McpProbeCache } from './opencode/health.js';
import { verifyOpencodeBin } from './opencode/pitfalls.js';
import {
  ocRunExecutor,
  ocRunParameters,
  OC_RUN_TOOL_NAME,
} from './tools/oc-run.js';
import {
  ocTasksExecutor,
  ocTasksParameters,
  OC_TASKS_TOOL_NAME,
} from './tools/oc-tasks.js';
import {
  ocStatusExecutor,
  ocStatusParameters,
  OC_STATUS_TOOL_NAME,
} from './tools/oc-status.js';
import {
  ocModelExecutor,
  ocModelParameters,
  OC_MODEL_TOOL_NAME,
} from './tools/oc-model.js';
import {
  ocAuthExecutor,
  ocAuthParameters,
  OC_AUTH_TOOL_NAME,
} from './tools/oc-auth.js';
import {
  ocMcpExecutor,
  ocMcpParameters,
  OC_MCP_TOOL_NAME,
} from './tools/oc-mcp.js';
import {
  ocPluginExecutor,
  ocPluginParameters,
  OC_PLUGIN_TOOL_NAME,
} from './tools/oc-plugin.js';
import {
  ocAssetsExecutor,
  ocAssetsParameters,
  OC_ASSETS_TOOL_NAME,
} from './tools/oc-assets.js';
import {
  ocSessionExecutor,
  ocSessionParameters,
  OC_SESSION_TOOL_NAME,
} from './tools/oc-session.js';
import {
  ocServiceExecutor,
  ocServiceParameters,
  OC_SERVICE_TOOL_NAME,
} from './tools/oc-service.js';
import {
  ocConfigExecutor,
  ocConfigParameters,
  OC_CONFIG_TOOL_NAME,
} from './tools/oc-config.js';
import { TtlCache, type OcMgmtDeps, type OcStatusDeps, type OcToolDeps, type OcToolsRuntime } from './tools/types.js';
import {
  createTurnPrepareHook,
  ledgerTaskLoader,
} from './hooks/turn-prepare.js';
import { createStatusLineHook } from './hooks/statusline.js';
import {
  type AgentLifecycleEvent,
  createSubagentCollector,
  type SettledInfo,
  type SubagentEndEvent,
  type SubagentProgressEvent,
  type SubagentSpawnEvent,
} from './hooks/subagent-events.js';
import { runNotify } from './observability/notify.js';
import {
  claimThenSendDailyReport,
  shouldTriggerDailyReport,
  DAILY_REPORT_DEFAULTS,
} from './observability/daily-report.js';
import { buildWidgetStats } from './observability/stats-summary.js';
import { createWorkboardCard, updateWorkboardCard } from './observability/workboard.js';
import {
  dispatchTaskAlert,
  dispatchSuccessNotify,
  routeSettlementNotify,
  type AlertDeps,
} from './observability/alert.js';
import { sweepOnce } from './lifecycle/lost-sweep.js';

export const PLUGIN_ID = 'harness-bridge-opencode';
export const PLUGIN_NAME = 'harness-bridge-opencode';
export const PLUGIN_VERSION = '0.1.0';
export const PLUGIN_DESCRIPTION =
  'Management and task-orchestration layer for opencode: tag-driven dispatch (oc_run), unified ledger (oc_tasks), one-shot status (oc_status), and eight management-domain tools (oc_model/oc_auth/oc_mcp/oc_plugin/oc_assets/oc_session/oc_service/oc_config) behind a unified confirm gate.';

/** 已注册工具名单（与 manifest contracts.tools 一致性单测门禁；02 §2.1） */
export const PLUGIN_TOOL_NAMES = [
  OC_RUN_TOOL_NAME,
  OC_TASKS_TOOL_NAME,
  OC_STATUS_TOOL_NAME,
  OC_MODEL_TOOL_NAME,
  OC_AUTH_TOOL_NAME,
  OC_MCP_TOOL_NAME,
  OC_PLUGIN_TOOL_NAME,
  OC_ASSETS_TOOL_NAME,
  OC_SESSION_TOOL_NAME,
  OC_SERVICE_TOOL_NAME,
  OC_CONFIG_TOOL_NAME,
] as const;

/** MCP 探活/清单/默认模型缓存 TTL（01 §2.8：探活结果缓存 10 分钟） */
const STATUS_CACHE_TTL_MS = 10 * 60_000;
/** oc_status 聚合 serve 客户端请求超时（本地 serve；独立于 CLI 兜底 120s 口径） */
const STATUS_REQUEST_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MS;

// ---------------------------------------------------------------------------
// 运行时（index 装配层持有；tools/钩子经 deps 惰性解析）
// ---------------------------------------------------------------------------

interface PluginRuntimeState extends OcToolsRuntime {
  config: PluginConfig;
  dataDir: string;
  tagsFile: string;
  ledgerDbPath: string;
  alertDeps: AlertDeps;
}

let runtimeRef: { key: string; rt: PluginRuntimeState } | null = null;

const EMPTY_TAG_DEFAULTS: TagFileDefaults = {
  cwd: null,
  timeoutMs: null,
  model: null,
  agent: null,
  confirm: null,
};

/** 标签登记表加载：缺失/损坏 fail-open 启动（空表）；oc_run 用到时 UnknownTagError 显性报错 */
function loadTagRegistryFailOpen(tagsFilePath: string, logWarn: (message: string) => void): TagRegistry {
  try {
    return loadTagRegistry(tagsFilePath);
  } catch (err) {
    logWarn(`标签登记表加载失败（${tagsFilePath}）：${err instanceof Error ? err.message : String(err)}——以空表启动，oc_run 用到标签时将显性报错`);
    return new TagRegistry(new Map(), EMPTY_TAG_DEFAULTS);
  }
}

function createRuntime(config: PluginConfig, logWarn: (message: string) => void): PluginRuntimeState {
  const dataDir = expandPath(config.dataDir);
  mkdirSync(dataDir, { recursive: true });
  const ledgerDbPath = join(dataDir, 'ledger.db');
  const ledger = new Ledger(ledgerDbPath);

  const tagsFile = config.tagsFile !== '' ? expandPath(config.tagsFile) : join(dataDir, 'tags.yaml');
  const registry = loadTagRegistryFailOpen(tagsFile, logWarn);

  const statusDeps: OcStatusDeps = {
    clientFactory: () =>
      new OpencodeClient({
        baseUrl: config.opencode.serveUrl,
        authRef: config.opencode.auth,
        timeoutMs: STATUS_REQUEST_TIMEOUT_MS,
      }),
    serveCache: new TtlCache(STATUS_CACHE_TTL_MS),
    mcpListCache: new TtlCache(STATUS_CACHE_TTL_MS),
    defaultModelCache: new TtlCache(STATUS_CACHE_TTL_MS),
    mcpProbeCache: new McpProbeCache(),
    // MCP 实调通道（经会话 prompt）P2 oc_mcp 批次接线；null = list-only 结论（坑防御 #1）
    mcpProbe: null,
    ledgerDbPath,
  };

  // 管理域（D1-D7）依赖（P1-1）：HTTP 主通道 + CLI 兜底绑定 + 写前备份落位 + bin 自检
  const clientFactory = statusDeps.clientFactory;
  const mgmtDeps: OcMgmtDeps = {
    clientFactory,
    runCli: (args, options) => runCliImpl(args, { timeoutMs: config.opencode.cliTimeoutMs, ...options }),
    backupDir: join(dataDir, 'backups'),
    verifyBin: () => verifyOpencodeBin(),
  };

  return {
    config,
    dataDir,
    tagsFile,
    ledgerDbPath,
    ledger,
    tagResolver: new TagResolver(registry, dispatchDefaultsFromConfig(config)),
    tagLookup: registry,
    dispatchDefaults: dispatchDefaultsFromConfig(config),
    confirmGate: new ConfirmGate(),
    overlapGuard: new OverlapGuard(),
    now: Date.now,
    status: statusDeps,
    mgmt: mgmtDeps,
    alertDeps: {
      dataDir,
      send: (payload) => runNotify({ command: config.notifyCommand, payload }),
      maxRetries: config.alertRetry.max,
      backoffMs: config.alertRetry.backoffMs,
      successNotifyMinDurationMs: config.successNotifyMinDurationMs,
    },
  };
}

/**
 * 惰性运行时解析（validatePluginConfig 在此收口：工具/钩子拿到的是缺省填充后的配置）。
 * 同配置复用同实例（WAL 单连接）；配置变化或重载重建（旧句柄关闭防 fd 泄漏）。
 */
function getRuntime(rawConfig: unknown, logWarn: (message: string) => void = () => {}): PluginRuntimeState {
  const config = validatePluginConfig(rawConfig);
  const key = JSON.stringify(config);
  if (runtimeRef !== null && runtimeRef.key === key) return runtimeRef.rt;
  if (runtimeRef !== null) {
    try {
      runtimeRef.rt.ledger.close();
    } catch {
      // 旧句柄关闭失败不影响新实例
    }
  }
  const rt = createRuntime(config, logWarn);
  runtimeRef = { key, rt };
  return rt;
}

/** tools 层 deps：execute(config) → 运行时（fail-loud：配置不合法当场报错） */
const toolDeps: OcToolDeps = {
  runtime: (config) => getRuntime(config),
  // Workboard 落卡投影（P3；fail-open——workboard 插件 disabled 或 RPC 失败只留痕不阻断）
  onTaskCreated: (task, ledger) => {
    // 顶层无 register 期 log 句柄——投影日志走 console（与 log.warn 同前缀便于 grep）
    void createWorkboardCard(
      {
        ledger,
        log: {
          info: (m) => console.info(`[harness-bridge-opencode] ${m}`),
          warn: (m) => console.warn(`[harness-bridge-opencode] ${m}`),
          error: (m) => console.error(`[harness-bridge-opencode] ${m}`),
        },
      },
      task,
    );
  },
};

// ---------------------------------------------------------------------------
// 工具注册（defineToolPlugin：typebox 参数 + execute；manifest 只声明名字清单）
// ---------------------------------------------------------------------------

const toolEntry = defineToolPlugin({
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  description: PLUGIN_DESCRIPTION,
  configSchema: pluginConfigSchema,
  tools: (tool) => [
    tool({
      name: OC_RUN_TOOL_NAME,
      label: 'OC Run',
      description:
        '标签驱动派单（01 §1.1）：tag-resolver 三级合并（显式参数 > 标签默认 > 全局默认）→ 确认档闸门' +
        '（required 返回 pending-confirm 并落台账）→ 组装官方 ACP spawn 计划（thinShell，按返回体 instruction ' +
        '立即执行 sessions_spawn）→ 台账落 running 记录并返回 {spawnPlan, taskId}；同任务重叠派单防御。' +
        '未知标签显性报错并列出可用标签；cwd 兜底在结果中标注。',
      parameters: ocRunParameters,
      execute: (params, config) => ocRunExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_TASKS_TOOL_NAME,
      label: 'OC Tasks',
      description:
        '任务台账查询（01 §1.2）：{taskId} 单任务详情（记录/参数快照/事件流）；{mailbox:true} 信箱消费' +
        '（pull-only，取回即打消费标记，跨重启持久）；否则清单查询 {status?, tag?, source?, since?, limit?}' +
        '（默认 50 条，摘要行：taskId ｜ tag ｜ 状态 ｜ 已耗时）。失败原因/耗时/token 进台账可审计。',
      parameters: ocTasksParameters,
      execute: (params, config) => ocTasksExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_STATUS_TOOL_NAME,
      label: 'OC Status',
      description:
        '一站式状态（01 §2.8，双档）：默认快照档 = 台账 + TTL 缓存聚合（serve 健康/版本/默认模型/MCP 连接状态/' +
        '磁盘占用/running 任务数），毫秒级零副作用可高频调用；probe:true 探测档 = 真跑 serve 探活 + 默认模型采集 ' +
        '+ MCP 清单与实调（结果刷新 10 分钟 TTL 缓存）。排障第一入口；MCP 健康结论以实调为准（list 状态不作结论）。',
      parameters: ocStatusParameters,
      execute: (params, config) => ocStatusExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_MODEL_TOOL_NAME,
      label: 'OC Model',
      description:
        '模型管理（01 §2.1 D1）：action:list = provider/model 清单 + 当前默认模型（读直通，usage:true 附带用量额度' +
        'experimental 标注）；action:switch-default = 默认模型切换（写，需确认——五步写流程 PATCH ' +
        '/api/experimental/config + reload + 读回验证，写前自动备份）。serve 不可用显性报错。',
      parameters: ocModelParameters,
      execute: (params, config) => ocModelExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_AUTH_TOOL_NAME,
      label: 'OC Auth',
      description:
        '凭证管理（01 §2.1 D1）：action:list = 凭证清单（读直通，输出经 redactRecord 脱敏——凭证字段只留尾 4 位）；' +
        'action:switch = 切换激活凭证（写，需确认）；action:login/logout = 走 CLI 发起并提示人工' +
        '（写，需确认；OAuth/device flow 插件只发起不代管交互）。switch 无 CLI 降级语义（serve 不可用显性报错）。',
      parameters: ocAuthParameters,
      execute: (params, config) => ocAuthExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_MCP_TOOL_NAME,
      label: 'OC Mcp',
      description:
        'MCP 管理（01 §2.2 D2）：action:list = 清单+连接状态（读直通；list 状态不作健康结论，坑防御 #1）；' +
        'action:connect = 单 server 启用（写，需确认，experimental 标注）；action:disconnect = 断开' +
        '（破坏性，强制两段式——affects 实拉该 server list 状态）；action:config-add/config-remove = ' +
        'opencode.jsonc mcp 段新增/删除（五步写流程，需确认）。',
      parameters: ocMcpParameters,
      execute: (params, config) => ocMcpExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_PLUGIN_TOOL_NAME,
      label: 'OC Plugin',
      description:
        '插件管理（01 §2.3 D3）：action:list = 插件清单（读直通）；action:check = 更新检查（读直通）；' +
        'action:update = 插件更新（写，需确认，更新后 bin 符号链接自检提示——坑防御 #2）；' +
        'action:remove = 插件移除（破坏性，强制两段式——affects 实拉插件名+版本清单，走 CLI，移除后 bin 自检）。',
      parameters: ocPluginParameters,
      execute: (params, config) => ocPluginExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_ASSETS_TOOL_NAME,
      label: 'OC Assets',
      description:
        '资产管理（01 §2.4 D4）：action:inventory = 四类资产盘点（读直通：agent/command/skill 只读 API + rules 目录扫描）；' +
        'action:visibility-check = 命令可见性自检（读直通：按 cwd 比对磁盘命令 vs API 清单——cwd 不对命令不加载）；' +
        'action:distribute = 资产分发（写，需确认：默认 dry-run 只出计划，apply:true 过闸门才落盘——' +
        '写前备份 + 写后只读 API 比对；路径越界显性拒绝）。',
      parameters: ocAssetsParameters,
      execute: (params, config) => ocAssetsExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_SESSION_TOOL_NAME,
      label: 'OC Session',
      description:
        '会话管理（01 §2.5 D5）：action:list/detail = 会话列表/详情（读直通）；action:interrupt = 中断会话' +
        '（写，需确认——派单卡死处置手段）；action:archive = 批量归档清理（破坏性，强制两段式——' +
        '按 olderThanDays 实拉将删会话清单→确认→逐个 DELETE，删除不可逆；时间不可解析的会话不进清单）。',
      parameters: ocSessionParameters,
      execute: (params, config) => ocSessionExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_SERVICE_TOOL_NAME,
      label: 'OC Service',
      description:
        '服务进程管理（01 §2.6 D6）：action:health = serve 探活（读直通，HTTP 200+版本才判健康）；' +
        'action:projects = 工作区注册清单（读直通）；action:patch-project = 工作区注册更新（写，需确认）；' +
        'action:start/stop/restart = 服务操作（走 CLI；stop/restart 破坏性强制两段式——affects 实拉台账 ' +
        'running 任务数，断开所有在跑会话；restart 后 best-effort 探活复核）。',
      parameters: ocServiceParameters,
      execute: (params, config) => ocServiceExecutor(toolDeps)(params, config),
    }),
    tool({
      name: OC_CONFIG_TOOL_NAME,
      label: 'OC Config',
      description:
        '基础设置（01 §2.7 D7）：action:read = 生效配置（读直通，输出经 redactRecord 脱敏）；' +
        'action:write = 配置写（写，需确认——五步流程 读→改→校验→写→reload+读回验证，写前自动 .bak.<ts>，' +
        '失败可从备份回滚）；action:drift = 配置漂移检测（读直通：全局 vs 工作区配置文件叶子路径 diff，' +
        'JSONC 容错解析，差异值脱敏呈现）。',
      parameters: ocConfigParameters,
      execute: (params, config) => ocConfigExecutor(toolDeps)(params, config),
    }),
  ],
});

// ---------------------------------------------------------------------------
// 结算 → 告警/成功通知路由（fire-and-forget，绝不阻断钩子）
// ---------------------------------------------------------------------------

async function notifySettlement(info: SettledInfo, rt: PluginRuntimeState): Promise<void> {
  const rec: TaskRecord = info.record;
  const route = routeSettlementNotify(rec);
  const taskInput = {
    id: rec.id,
    tag: rec.tag,
    title: rec.title,
    status: rec.status,
    durationMs: rec.durationMs,
    errorText: rec.errorText,
  };
  if (route === 'alert') {
    await dispatchTaskAlert(taskInput, rt.alertDeps);
    return;
  }
  if (route === 'success-notify') {
    await dispatchSuccessNotify(taskInput, rt.alertDeps);
  }
}

// ---------------------------------------------------------------------------
// 插件入口（definePluginEntry：工具注册复用 toolEntry.register + 钩子接线）
// ---------------------------------------------------------------------------

const entry = definePluginEntry({
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  description: PLUGIN_DESCRIPTION,
  configSchema: buildJsonPluginConfigSchema(pluginConfigSchema as unknown as Record<string, unknown>),
  register(api) {
    // 配置收口：validatePluginConfig 校验 + 缺省填充（fail-loud：配置不合法插件拒绝启动）
    const cfg = validatePluginConfig(api.pluginConfig ?? {});
    const log = {
      info: (message: string): void => {
        try {
          api.logger.info(`[harness-bridge-opencode] ${message}`);
        } catch {
          // 日志失败不影响主流程
        }
      },
      warn: (message: string): void => {
        try {
          api.logger.warn(`[harness-bridge-opencode] ${message}`);
        } catch {
          // ignore
        }
      },
      error: (message: string): void => {
        try {
          api.logger.error(`[harness-bridge-opencode] ${message}`);
        } catch {
          // ignore
        }
      },
    };
    const rt = getRuntime(cfg, log.warn);
    log.info(`运行时就绪：dataDir=${rt.dataDir} tags=${rt.tagsFile} ledger=${rt.ledgerDbPath}`);

    // 工具注册（defineToolPlugin 形状：manifest 名单一致性与 PLUGIN_TOOL_NAMES 由单测门禁）
    toolEntry.register(api);

    // ---- 钩子一：agent_turn_prepare（每回合注入 running/pending-confirm 清单，fail-open）----
    if (cfg.turnPrepareEnabled !== false) {
      api.on(
        'agent_turn_prepare',
        createTurnPrepareHook({
          loadTasks: ledgerTaskLoader(() => rt.ledger),
          timeoutMs: 2_000, // 2s 超时保护（03 §2.2）
          maxLines: 15, // 注入文本 ≤15 行
        }),
      );
    }

    // ---- 钩子二：message_sending（出站状态行，fail-open 不阻断发送）----
    if (cfg.statusLineEnabled !== false) {
      api.on(
        'message_sending',
        createStatusLineHook({
          ledger: () => rt.ledger,
          taskboardFile: cfg.taskboardFile !== '' ? expandPath(cfg.taskboardFile) : null,
          maxItems: 5, // 超 5 条折叠（01 §1.3）
        }),
      );
    }

    // ---- 钩子三：subagent_spawned/progress/ended（辅助通道，全 fail-open）----
    // 结算 → 告警/成功通知经 onSettled 回调接线（hooks 不 import observability/，依赖规则）
    const collector = createSubagentCollector({
      ledger: () => rt.ledger,
      onSettled: (info) => {
        // fire-and-forget：告警链路自身带重试/落盘兜底，异常不冒泡到钩子
        void notifySettlement(info, rt).catch((err: unknown) => {
          log.error(`结算通知派发失败（task=${info.taskId}）：${err instanceof Error ? err.message : String(err)}`);
        });
        // Workboard 卡片终态同步（P3；fail-open）
        void updateWorkboardCard(
          { ledger: rt.ledger, log },
          { id: info.taskId, status: info.record.status, title: info.record.title ?? info.taskId },
        ).catch(() => {
          // updateWorkboardCard 内部已 fail-open 留痕；此处兜异常防冒泡
        });
        // mailbox 写入端（P3 迁入；01 §1.2）：终态结算写 task.result 消息（pull-only，oc_tasks mailbox 消费）
        try {
          const record = info.record;
          const runId = typeof record.meta?.['runId'] === 'string' ? (record.meta['runId'] as string) : null;
          rt.ledger.appendMessage({
            kind: 'result',
            corrId: runId ?? info.taskId,
            fromAgent: 'harness-bridge-opencode',
            body: {
              taskId: info.taskId,
              status: record.status,
              outcome: info.outcome,
              reason: info.mapping.reason,
              durationMs: record.durationMs,
              title: record.title,
            },
          });
        } catch (err) {
          log.warn(`mailbox 写入失败（task=${info.taskId}，不阻断）：${err instanceof Error ? err.message : String(err)}`);
        }
      },
      onUnknownOutcome: (info) => {
        // 未知 outcome fail-loud 留痕（不定态，终态留给主通道/lifecycle 流）
        log.error(`未知 subagent outcome（task=${info.taskId ?? '无匹配'}）：${info.outcome}——fail-loud 记录原文`);
      },
      onEndedUnmatched: (info) => {
        // 排障留痕：证明事件已派发但未匹配台账（区分「事件未派发」与「派发未匹配」两类根因）
        log.warn(`subagent_ended 无匹配台账任务（runId=${info.runId ?? '无'} child=${info.childSessionKey ?? '无'} outcome=${info.outcome}）`);
      },
      onError: (err, hook) => {
        log.error(`${hook} 钩子异常（fail-open 不阻断宿主）：${err instanceof Error ? err.message : String(err)}`);
      },
    });
    // ---- dashboard widget 数据源（01 §3 档1；operator.read Gateway RPC，manifest dataBindings 消费）----
    api.registerGatewayMethod(
      'harness-bridge-opencode.stats.summary',
      (opts) => {
        try {
          opts.respond(true, buildWidgetStats(rt.ledger, rt.now()));
        } catch (err) {
          opts.respond(false, { error: err instanceof Error ? err.message : String(err) });
        }
      },
      { scope: 'operator.read' },
    );

    api.on('subagent_spawned', (event: SubagentSpawnEvent, ctx) => collector.onSpawned(event, ctx ?? undefined));
    api.on('subagent_progress', (event: SubagentProgressEvent, ctx) => collector.onProgress(event, ctx ?? undefined));
    api.on('subagent_ended', (event: SubagentEndEvent, ctx) => collector.onEnded(event, ctx ?? undefined));

    // ---- 宿主内置 agent events lifecycle 流订阅（03 §2.2 三路终态结算的主通道）----
    // 宿主 ACP spawn 不派发 subagent_spawned（旧插件 12-12 实测），runId/sessionKey 绑定
    // 断链；lifecycle 流对子 run 完整派发终态相位（phase:end/error），按 sessionKey 匹配
    // 结算（与 subagent_ended 双路幂等，ledger 终态先到先得）。optional-chaining 兜底旧宿主。
    const agentEvents = (api as { agent?: { events?: { registerAgentEventSubscription?: (sub: { id: string; streams: string[]; handle: (event: AgentLifecycleEvent) => void }) => void } } }).agent?.events;
    agentEvents?.registerAgentEventSubscription?.({
      id: 'harness-bridge-opencode-lifecycle',
      streams: ['lifecycle'],
      handle: (event: AgentLifecycleEvent) => {
        void collector.onLifecycleEvent(event);
      },
    });

    // ---- lost-sweep：启动扫描一次 + 周期兜底定时器（01 §1.2 僵尸清扫；三路终态结算的第三路兜底）----
    let sweepTimer: ReturnType<typeof setInterval> | null = null;
    const runSweep = (phase: string): void => {
      try {
        const sweep = sweepOnce({ ledger: rt.ledger, defaultTimeoutMs: cfg.defaultTimeoutMs });
        if (sweep.lostCount > 0) {
          log.warn(`${phase}清扫：${sweep.lostCount} 条 running 残留已标 lost（另 ${sweep.skippedTerminal} 条终态竞态跳过）`);
        }
      } catch (err) {
        log.error(`${phase} lost-sweep 失败（不影响主功能）：${err instanceof Error ? err.message : String(err)}`);
      }
    };
    runSweep('启动');
    sweepTimer = setInterval(() => runSweep('周期'), 60_000);
    sweepTimer.unref?.();

    // ---- 每日日报（P1-2；claim-then-send 跨代际幂等，02 §6「日报提前至 P1 防功能空窗」）----
    // tick 每分钟重读 claim 文件判定（不信任内存态——插件代际 retain 教训）；先占坑后发送。
    const dailyReportConfig = {
      enabled: cfg.dailyReport?.enabled ?? DAILY_REPORT_DEFAULTS.enabled,
      hour: cfg.dailyReport?.hour ?? DAILY_REPORT_DEFAULTS.hour,
      minute: 0,
    };
    let dailyReportTimer: ReturnType<typeof setInterval> | null = null;
    const runDailyReportTick = (): void => {
      if (!shouldTriggerDailyReport(dailyReportConfig, new Date())) return;
      void claimThenSendDailyReport({
        ledger: rt.ledger,
        claimFile: join(rt.dataDir, 'daily-report-claims.json'),
        notifyCommand: cfg.notifyCommand,
      })
        .then((outcome) => {
          if (outcome.action === 'sent' || outcome.action.startsWith('send-failed') || outcome.action === 'no-command') {
            log.info(`日报 tick：${outcome.action}（${outcome.note}）`);
          }
        })
        .catch((err: unknown) => {
          log.error(`日报 tick 异常（fail-open）：${err instanceof Error ? err.message : String(err)}`);
        });
    };
    dailyReportTimer = setInterval(() => runDailyReportTick(), 60_000);
    dailyReportTimer.unref?.();

    // ---- 网关停止：释放台账句柄（WAL 已在每次 sweep/checkpoint 时收口）----
    api.on('gateway_stop', async () => {
      try {
        if (sweepTimer !== null) {
          clearInterval(sweepTimer);
          sweepTimer = null;
        }
        if (dailyReportTimer !== null) {
          clearInterval(dailyReportTimer);
          dailyReportTimer = null;
        }
        rt.ledger.close();
      } catch {
        // ignore
      }
    });
  },
});

// 保留 tool-plugin 元数据（openclaw plugins build 生成 manifest 依赖，旧仓同形状）
const toolMeta = getToolPluginMetadata(toolEntry);
if (toolMeta) {
  Object.defineProperty(entry, Symbol.for('openclaw.plugin-sdk.tool-plugin.metadata'), {
    value: toolMeta,
    enumerable: false,
  });
}

export default entry;
