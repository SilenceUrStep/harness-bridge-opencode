# P0-1 交付报告：config 层 + core 核心域 + 单测

> 交付批次：P0-1（任务书：~/jarvis/tmp/hbo-tasks/P0-1-config-core.md）
> 日期：2026-12-29
> 验收结果：`npm run build` 零错误 ✅ · `npm test` 全绿 ✅（8 文件 / 122 用例）· 全部测试离线可跑 ✅

---

## 1. 范围与依赖

按任务书范围实现 config 层 + core 核心域 + vitest 单测；未实现 tools/hooks/runner（后续批次）。

| 依赖 | 类型 | 用途 |
|------|------|------|
| better-sqlite3 13.2.0 | 运行 | 台账同步驱动（任务书指定） |
| @sinclair/typebox 0.34.x | 运行 | configSchema / 工具 schema 同源（任务书指定） |
| yaml 2.9.x | 运行 | tags.yaml 解析（任务书指定，03 文档的 js-yaml 由任务书更新为 yaml） |
| openclaw 2026.12.22 | dev | `src/index.ts` 类型解析（peerDep 声明不变） |
| @types/better-sqlite3 9.6.x | dev | better-sqlite3 未自带类型 |

## 2. 模块清单

| 文件 | 职责 | 关键导出 |
|------|------|----------|
| `src/config/schema.ts` | 插件 configSchema 唯一手写真源（03 §5.1 键位）+ fail-loud 校验 | `pluginConfigSchema`、`PluginConfig`、`validatePluginConfig`、`ConfigValidationError`、`DEFAULT_AUTO_ALLOW_LIST` |
| `src/config/defaults.ts` | 全局默认值（以 typebox default 为唯一来源）+ 路径 env 化 | `defaultPluginConfig`、`expandPath`、`dispatchDefaultsFromConfig` |
| `src/config/tags.ts` | 标签登记表 YAML 加载/校验/合并（03 §4.1） | `parseTagRegistry`、`loadTagRegistry`、`TagRegistry`、`parseTimeoutMs`、`TagSchemaError`、`MAX_TAGS` |
| `src/core/types.ts` | 全局类型（零依赖） | `TaskStatus`/`TaskSource`/`TaskRecord`/`TaskEvent`/`MessageRecord`/`TagSpec`/`TagLookup`/`ConfirmPolicy`/`DispatchDefaults`/`ResolvedDispatch` + 枚举守卫 |
| `src/core/ledger.ts` | SQLite 台账：三表 DDL + 纯同步 API | `Ledger`、`LedgerError`、`MESSAGE_STORE_CAP` |
| `src/core/tag-resolver.ts` | 标签解析（三级合并唯一定义点） | `TagResolver`、`mergeDispatchParams`、`UnknownTagError` |
| `src/core/confirm-gate.ts` | 确认档闸门（非阻塞） | `ConfirmGate`、`ConfirmDecision`、`PendingConfirmRequest` |
| `src/core/dedup.ts` | claim-then-send 幂等原语 | `checkOrCreate`、`readClaim`、`releaseClaim`、`claimMarkerPath` |
| `src/core/redact.ts` | 输出脱敏 | `redactValue`、`redactRecord`、`normalizePath` |
| `vitest.config.ts` | 测试入口（`tests/**/*.test.ts`） | — |

### 对外 API（任务书点名的台账 API 全部就位）

`Ledger(dbPath)` → `insertTask` / `updateTaskStatus` / `listTasks` / `getTask` / `appendEvent` / `listEvents` / `takeMessages` / `appendMessage` / `countMessages` / `pruneEventsBefore` / `pruneConsumedMessagesBefore` / `checkpoint` / `journalMode` / `foreignKeysEnabled` / `close`，全部纯同步。

## 3. 表结构摘要（03 §4.2 为准）

```sql
task        (id TEXT PK, tag, agent, cwd, model, title, status TEXT NOT NULL,
             source TEXT NOT NULL, session_id, pid, exit_code, error_text,
             cost_tokens, started_at, ended_at, duration_ms, meta TEXT)
-- 索引: idx_task_status(status), idx_task_tag(tag, started_at)
task_event  (id INTEGER PK AUTOINCREMENT, task_id NOT NULL REFERENCES task(id),
             ts NOT NULL, kind NOT NULL, payload TEXT)
-- 索引: idx_event_task(task_id, ts)
message     (id INTEGER PK AUTOINCREMENT, corr_id, from_agent, to_agent,
             kind NOT NULL, body TEXT NOT NULL, created_at, consumed_at)
```

- PRAGMA：`journal_mode = WAL` + `foreign_keys = ON` + `synchronous = NORMAL` + `busy_timeout = 5000`；构造时执行**启动 checkpoint**（03 §3.4 坑#7），`checkpoint()` 可重复调用（定时 checkpoint 由 lifecycle 批次挂到 lost-sweep）。
- 状态机口径：`running|success|failed|timeout|lost|pending-confirm`；终态集合 `success/failed/timeout/lost`。
- **终态结算幂等（先到先得）**：已终态且目标状态不同 → `applied:false, reason:'terminal-settled'`，支撑 03 §2.2 三路结算；同终态补写细节（enrich）允许；`pending-confirm ↔ running` 往返允许。
- mailbox：`takeMessages` pull-only 事务内消费打标；`appendMessage` 就地收敛存量上限 20 条（未消费优先保留）；`mgmt:<domain>` / `__system__` 标识口径常量导出于 types.ts。

## 4. 标签校验口径（03 §4.1 + 任务书）

- 名称 `[a-z0-9-]{2,32}`；总数 ≤9；version 必须 = 1；顶层/标签/defaults 三层未知字段全部报错。
- **cwd 来源必须绑定**：`cwd` 或 `inherit: global` 二选一（02 坑#2「cwd 决定命令加载，派单 cwd 显式传」；03 §4.1 示例注「必填其一」），并存视为冲突。
- **至少一项行为差异**（cwd/timeout/model/agent/confirm 与 defaults 不同）。
- timeout 支持 `30m/1h/2s/500ms/1d`/纯毫秒；解析失败即报错不静默取默认。
- agent 记为字符串引用（或 null=通用人格）；**跨 workspace 存在性校验延后至 opencode 层**（core 不触网，03 §4.1 的 GET /api/agent 校验归 opencode 批次）。
- 三级合并「显式 > 标签 > 全局」：唯一定义点在 `core/tag-resolver.ts`（`mergeDispatchParams`），`TagRegistry.resolve()` 复用之，防两处漂移；`fallbackCwd:true` 仅在显式与标签均未配 cwd 时标注（`inherit: global` 属有意选择，不算兜底）。

## 5. 用例分布（122 个）

| 测试文件 | 用例数 | 覆盖重点 |
|----------|--------|----------|
| tests/config/schema.test.ts | 12 | 全默认填充对齐 03 §5.1、未知字段 fail-loud（含 statusLine/baseUrl 漂移键）、枚举/范围/类型、返回值引用隔离 |
| tests/config/defaults.test.ts | 10 | `~/` 与 `$VAR`/`${VAR}` 展开、未定义变量保持原样、派单默认映射 |
| tests/config/tags.test.ts | 27 | 03 §4.1 示例完整解析、defaults 折叠、timeout 边界、名称/上限/未知字段/cwd 绑定/行为差异、临时文件加载 |
| tests/core/ledger.test.ts | 35 | 三表列对齐（PRAGMA table_info）、WAL/foreign_keys、hboc_ 主键、meta JSON 往返、终态幂等、查询维度、事件流、mailbox 消费语义与 20 条滚动、重开持久化 |
| tests/core/tag-resolver.test.ts | 11 | 三级链逐字段断言、fallbackCwd 边界、env 浅合并、未知标签列可用标签 |
| tests/core/confirm-gate.test.ts | 6 | auto 直通 / required 挂起对象 / 破坏性第 3 层闸门 / destructivePolicy 可配 |
| tests/core/dedup.test.ts | 9 | 先写标记再返回、二次认领 false、O_EXCL 不覆盖外部标记、嵌套目录、key 哈希防穿越 |
| tests/core/redact.test.ts | 12 | 尾 4 位边界（≤4 全掩码）、凭证键变体、递归、数值不误伤、home 路径折叠 |

ledger 测试全部使用 `fs.mkdtempSync` 临时目录、每用例独立 db 文件，离线可跑（无网络、无 opencode 依赖；core 仅 import better-sqlite3 / node:fs / node:path / node:os / node:crypto）。

## 6. 关键实现决策与偏差说明

1. **配置键名以 03 §5.1 为准**：任务书速记中的 `opencode.baseUrl/username/password/envPrefix/statusLine` 在 03 文档中对应 `opencode.serveUrl` / `opencode.auth`（env: 引用）/ `statusLineEnabled`——按任务书「以 03 文档为准」执行；schema `additionalProperties:false` 使漂移键名 fail-loud。
2. **三级合并单点实现**：合并逻辑在 `core/tag-resolver.ts`，`config/tags.ts` 以 `TagRegistry.resolve` 复用（防两处漂移，与 manifest 同源生成同一精神）。
3. **「每标签必含 cwd/timeout 至少一项行为差异」的实现口径**：拆为「cwd 来源必须绑定（cwd 或 inherit:global）」+「至少一项行为差异」两条；纯 agent-only 标签会被拒——与 02 坑#2 的 cwd 纪律一致。
4. **`src/index.ts` 必要修正**（任务书允许「必要时修改」）：openclaw 2026.12.22 的 exports 无 `./plugin` 子路径，改为 `openclaw/plugin-sdk/plugin-entry`；`definePluginEntry` 需 `id/name/description` 必填字段。装配逻辑仍为占位。
5. **保留策略原语先行**：`pruneEventsBefore` / `pruneConsumedMessagesBefore` 属表数据原语（纯 SQL），30 天/7 天/每日 21:00 的定时调度归 lifecycle / observability 批次。
6. **git 身份**：沿用仓库现有配置（SilenceUrStep）。02 文档铁律#73 要求「中科软-李冠华」，待确认对应 git 邮箱后统一调整（本次未擅自改动全局/仓库 git 身份）。
7. **npm install-scripts 未审批**：npm 11 的脚本审批机制拦下了 openclaw/esbuild 等包的 postinstall——不影响本批次类型解析与测试；部署批次如需 openclaw 完整 postinstall 再显式批准。

## 7. 已知限制（后续批次承接）

- agent 跨 workspace 盘点校验（GET /api/agent）→ P0-2 opencode 层。
- manifest 生成（scripts/gen-manifest.ts，消费 `pluginConfigSchema`）→ 后续批次。
- 定时 checkpoint / 事件 30 天清理调度 / 僵尸清扫 → P0-3 lifecycle 批次。
- configSchema 与 manifest 的一致性门禁（plugin:validate + 清单比对）→ P0-4。

## 8. 验证记录

```
npm run build   → tsc -p tsconfig.json 零错误（ESM + NodeNext + strict + noUncheckedIndexedAccess）
npm test        → vitest run：Test Files 8 passed (8) · Tests 122 passed (122) · 全离线
端到端装配冒烟   → dist 产物链路：parseTagRegistry → TagResolver.resolve → ConfirmGate.evaluate
                  → Ledger（建卡/事件/结算）→ dedup claim → redact，全部通过
导入审计        → core/ 仅 better-sqlite3 + node:fs/os/path/crypto；config/ 仅 typebox/yaml + core 类型；
                  全仓无网络模块、core/ 零 opencode 引用
```
