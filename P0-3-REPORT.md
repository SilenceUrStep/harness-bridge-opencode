# P0-3 交付报告：三工具 + 三钩子 + 观测/告警 + 兜底清扫 + 完整装配

> 批次：P0-3（tools / hooks / observability / lifecycle / index 装配）
> 日期：2026-12-29
> **验收结果：`npm run build` 零错误；`npm test` 452 用例全绿（29 文件）；dist node-load 冒烟通过；manifest contracts.tools 一致性门禁通过。**

## 范围与分层

| 分层 | 本批次产出 | 依赖规则（硬约束） | 达成 |
| --- | --- | --- | --- |
| `src/tools/` | oc_run / oc_tasks / oc_status 三工具 + 共享运行时视图/TtlCache | tools/ → core/ + runner/（oc_run、oc_tasks）；oc_status 直连 opencode/；不 import config/、hooks/ | ✅ |
| `src/hooks/` | turn-prepare / statusline / subagent-events 三宿主钩子 | hooks/ 只 import core/ + 本目录；全 fail-open（绝不阻断消息发送/回合开始） | ✅ |
| `src/observability/` | notify.ts / alert.ts | observability/ 只依赖 core/ + 本目录（发送通道经 notify；防重经 core/dedup） | ✅ |
| `src/lifecycle/` | lost-sweep.ts（导出 sweepOnce） | lifecycle/ → core/；零网络 | ✅ |
| `src/index.ts` | defineToolPlugin + definePluginEntry 完整装配 | 装配层收口 config/runtime/依赖注入 | ✅ |

## 模块清单

| 模块 | 关键行为 | 设计依据 |
| --- | --- | --- |
| `tools/oc-run.ts` | tag-resolver 三级合并（显式>标签>全局）→ 未知标签显性报错并列可用标签 → OverlapGuard 重叠防御 → confirm-gate（required → pending-confirm 落卡 + confirm 事件，不占指纹位）→ buildAcpSpawnPlan（SpawnPlanError fail-loud，失败回收指纹位）→ 台账 running 记录（source=acp，meta 存参数快照/指纹/timeout，任务书只存单行摘要）+ spawned 事件 → 返回 {taskId, spawnPlan, instruction, notes}；cwd 兜底在结果标注 | 01 §1.1、03 §6.2 |
| `tools/oc-tasks.ts` | taskId 详情（记录+参数快照+事件流）/ mailbox 消费（takeMessages pull-only）/ 清单过滤（status/tag/source/since/limit，默认 50 上限 1000，摘要行 `taskId ｜ tag ｜ 状态 ｜ 已耗时`）；status/source 枚举越界与 since 不可解析 fail-loud | 01 §1.2 |
| `tools/oc-status.ts` | **双档**：快照档（默认）= 台账 + TTL 缓存聚合（serve/版本/默认模型/MCP list/磁盘三件套/running 计数），零副作用毫秒级；probe 档 = probeServe 真跑 + GET /api/config 默认模型 + GET /api/mcp 清单 + 注入式 MCP 实调，结果刷新 10 分钟 TTL 缓存；MCP 健康结论唯一出口 pitfalls.resolveMcpHealth（坑 #1：无实调通道 reliable=false 显性标注）；缓存过期惰性淘汰 | 01 §2.8、03 §3.4 |
| `hooks/turn-prepare.ts` | agent_turn_prepare：running+pending-confirm 清单注入 ≤15 行（超折叠），无任务零注入；2s 超时 Promise.race 保护；同步 throw 归一化 rejected promise；全链路 fail-open 返回 undefined | 01 §1.6、03 §2.2 |
| `hooks/statusline.ts` | message_sending（发送前可改写；message_sent 是 post-send void 不可用）：末尾追加 `[harness-bridge-opencode] 当前后台任务 N 个`，超 5 条折叠；双源（台账 running + taskboard.md 进行中段容错解析）去重（running id 交叉 + 文本归一）；MEDIA 指令行前插入；`[harness-bridge` 已存在跳过；NO_REPLY/空跳过；异常静默 fail-open | 01 §1.3、审计 P0-1 |
| `hooks/subagent-events.ts` | spawned/progress/ended 辅助通道（主通道=lifecycle 流）：spawned/progress(started) 补 sessionKey 映射（runId>sessionId>label>childKey），sessionId 不匹配帧丢弃+计数（防串台）；ended 按 outcome 全量映射 ok→success / error→failed / timeout→timeout / killed→failed / reset·deleted→lost 附原因；未知枚举 fail-loud 记录原文不定态；终态幂等靠 ledger.updateTaskStatus terminal-settled；结算经 onSettled 回调交装配层接告警（hooks 不 import observability/） | 01 §1.7、03 §2.2 |
| `observability/notify.ts` | /bin/sh -c 统一入口（error 监听兜底，旧仓无监听崩网关教训）；env 注入 HB_TASK_ID/TAG/STATUS/EXIT_CODE/DURATION/LOG_FILE；未配置 → noop 显性标注；30s 超时 SIGTERM；输出尾部 2000 字符截断；spawn 可注入（core SpawnImpl） | 03 §2.4、§5.1 |
| `observability/alert.ts` | 失败必推口径 failed/timeout/lost；claim-then-send 防重（core/dedup）；送达重试 1+alertRetry.max（默认 2）次退避 alertRetry.backoffMs；重试额度用尽释放 claim + 落盘 `<dataDir>/pending-alerts/<ts>-<taskId>-<status>.json`；`replayPendingAlerts()` 补发成功即删（定时器挂载留 P0-4）；成功通知按 successNotifyMinDurationMs 阈值过滤（耗时未知不推）；notifyCommand 未配置 → no-command 不落盘不占 claim | 01 §1.4、03 §5.1 |
| `lifecycle/lost-sweep.ts` | `sweepOnce()`：扫 running——pid 消失（仅 exec/headless 来源，defaultPidAlive EERM/EPERM 容错）→ lost 附原因；超时未结算（meta.timeoutMs ?? defaultTimeoutMs 600000，严格大于）→ lost 附原因；终态竞态 skippedTerminal 计数不覆写；结束顺带 WAL checkpoint（TRUNCATE，坑 #7）；judgeLostCandidate 纯函数 + pidAlive/now 可注入；定时器挂载留 P0-4 | 01 §1.2、03 §2.2/§4.2 |
| `index.ts` | `defineToolPlugin`（三工具 typebox 参数 + execute）→ `definePluginEntry`（register：validatePluginConfig 收口 → mkdir dataDir → Ledger（WAL）→ loadTagRegistry fail-open 空表 → 运行时（TagResolver/ConfirmGate/OverlapGuard/TtlCache×3/McpProbeCache）→ toolEntry.register(api) → 三钩子 api.on 接线（turnPrepareEnabled/statusLineEnabled 开关）→ onSettled 接 dispatchTaskAlert/dispatchSuccessNotify → 启动 sweepOnce 一次 → gateway_stop 关台账）；`buildJsonPluginConfigSchema(pluginConfigSchema as unknown as Record<string, unknown>)`；配置变化重建运行时（旧句柄关闭防 fd 泄漏） | 旧仓装配形状 + 全新代码 |

## 覆盖度（新增用例 164 个）

| 套件 | 文件 | 用例 | 覆盖要点 |
| --- | --- | --- | --- |
| tests/tools | oc-run.test.ts / oc-tasks.test.ts / oc-status.test.ts + helpers.ts | 52 | 派单全链路（三级合并/确认闸门/重叠防御/失败回收指纹位）、台账三模式（过滤/详情/mailbox pull-only）、双档状态（快照零副作用/probe 刷缓存/坑 #1 结论标注/TTL 过期） |
| tests/hooks | turn-prepare.test.ts / statusline.test.ts / subagent-events.test.ts | 55 | 注入折叠+超时+fail-open、状态行双源去重+MEDIA 前插+防重、outcome 全映射+串台丢弃+终态幂等（ledger terminal-settled 直证） |
| tests/observability | notify.test.ts / alert.test.ts | 38 | HB_* env 注入、超时 kill、重试+落盘补发、claim 语义、成功阈值、replay 成功即删/损坏跳过 |
| tests/lifecycle | lost-sweep.test.ts | 15 | pid 消失（仅 exec/headless）、超时兜底阈值边界、终态竞态 stale-view 防御、空台账、幂等连跑 |
| tests/index | manifest.test.ts | 4 | manifest contracts.tools ↔ PLUGIN_TOOL_NAMES ↔ 三工具常量三方一致、版本 0.1.0 三方对齐 |

全量：**29 文件 / 452 用例全绿**（P0-2 存量 288 + 本批 164）。

## 硬约束核对

- ✅ hooks/ 只 import core/ + 本目录（subagent-events 的告警接线经 onSettled 回调注入，无反向依赖）
- ✅ 三钩子全 fail-open（超时/异常一律返回 undefined，绝不阻断消息发送/回合开始）
- ✅ tools/ 经 runner/（oc_run：buildAcpSpawnPlan+OverlapGuard）或直连 opencode/（oc_status）；不 import config/（配置由 index.ts 装配映射）
- ✅ observability/ 只依赖 core/
- ✅ 测试全离线：真实 Ledger @ 临时目录、fake-child 假进程、假 send 通道、注入 pidAlive/now/client，零真实 serve、零真实通知
- ✅ ESM/strict 零错误（tsconfig strict + noUncheckedIndexedAccess + NodeNext）
- ✅ manifest `contracts.tools = ["oc_run","oc_tasks","oc_status"]`，version 0.1.0（package.json/PLUGIN_VERSION 三方一致）
- ✅ 小步提交 `<domain>: <description>`（tools / hooks / observability / lifecycle / index / tests × 2）

## 已知限制与后续批次衔接

1. **MCP 实调通道未接线**（oc_status `mcpProbe: null`）：probe 档只有 list 观察结论 reliable=false（坑 #1 诚实口径）；真实实调通道经会话 prompt，P2 oc_mcp 批次接线（tools/types.ts 已留 `McpProbeRunner` 注入口）。
2. **replayPendingAlerts 定时器未挂载**：手动/测试可调；周期补发（建议 5 分钟）与 sweepOnce 周期定时器统一留 P0-4 lifecycle 批次。
3. **subagent 钩子为辅助通道**：主通道是宿主 agent events lifecycle 流（官方 ACP spawn 不派发 subagent 钩子）；本通道只补 sessionKey 映射与 ended 结算，建卡责任在主通道（oc_run/oc_scan）。
4. **taskboard.md 路径来自配置**（`taskboardFile`）：未配置时状态行只用台账单源；解析器对段缺失/空段/格式漂移容错（空数组），标题匹配大小写不敏感。
5. **oc_run 的 spawnPlan 由宿主执行**（thinShell 语义）：插件只组装计划并落台账，返回 instruction 指引宿主立即执行官方 sessions_spawn；退出/结果采集依赖 lifecycle 流（P0-4 挂钩 run events）。
