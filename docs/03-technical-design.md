# harness-bridge-opencode 技术设计文档

> 版本 v0.3 · 2026-12-27 · 三路审计修订版（P0×5/P1×10/P2 项已合入）· 配套《功能设计文档》《工程结构文档》
> 定位：实现层面的技术选型、与 OpenClaw 内部机制的关联方式、数据结构设计、配置结构设计、安全与容错设计。

---

## 1. 技术栈

| 层 | 选型 | 依据 |
|----|------|------|
| 语言/运行时 | TypeScript 5.9 + ESM，Node ≥24 | 对齐旧插件与宿主（Node v24.23.0） |
| 工具 schema | typebox | OpenClaw contracts.tools 声明格式，旧插件同款 |
| 台账存储 | SQLite（better-sqlite3 同步驱动）+ WAL | 单机单写者、毫秒级查询、旧插件验证过的形态 |
| 测试 | vitest | 旧插件 345 用例同栈 |
| 标签登记表 | YAML（js-yaml） | 人可读可手编，加载时 schema 校验 |
| opencode 通道 | serve HTTP（主）+ CLI（兜底）+ 文件系统（资产写） | 能力边界清单结论 |

**明确不用**：独立常驻 server（12-12 三路评估否决过）、Redis/消息队列（黑板走 SQLite+文件）、WebSocket（官方钩子已覆盖）。

## 2. 与 OpenClaw 内部机制的关联

### 2.1 manifest 声明面（openclaw.plugin.json）

```jsonc
{
  "id": "harness-bridge-opencode",
  "version": "0.1.0",
  "configSchema": { /* §5 配置结构 */ },
  "activation": { "onStartup": true },
  "contracts": {
    "tools": [ /* 11 个 oc_* 工具名字符串数组（亲验 type=list）——manifest 只声明工具名清单，
                   工具定义（typebox 参数 + execute）在 src/tools/ 经 defineToolPlugin 注册；
                   manifest 名单与代码注册清单需一致性门禁（plugin:validate + 单测比对） */ ]
  },
  "dashboard": {
    "dataBindings": [ /* P2：widget 数据绑定，经 Gateway RPC 读 ledger.db 聚合 */ ]
  },
  "uiCapabilities": { /* P3：panel/action 只读入口 */ }
}
```

要点：
- **contracts.tools 是工具名字符串数组，不是完整工具定义**（审计 P0-2 实锤）——定义在 src/tools/ 经 defineToolPlugin 注册；manifest 漏声明名字工具即不暴露（旧插件 mailbox_fetch 漏声明坑），每次加工具先改 manifest 名单再写实现，plugin:validate + 清单一致性单测双门禁
- 工具 execute 签名：`(args, ctx) => { content, details }`；宿主会包装返回值，钩子侧取值须按包装结构（旧插件 taskboard 探针失效的根因，防御性处理）

### 2.2 生命周期钩子与事件通道（消费官方事件，不造事件源）

**主通道 = agent events lifecycle 流**（phase:end/error 完整派发终态相位）；钩子为辅助——宿主 ACP spawn 从不派发 subagent_spawned/subagent_ended（旧插件 official-collector.ts:19-23 源码实锤，审计 P0-4），照钩子为主通道设计台账建卡会落空。

| 钩子/通道 | 用途 | 关键实现约束 |
|------|------|-------------|
| `agent_turn_prepare` | 每回合注入后台任务清单 | 2s 超时保护；无任务零注入；fail-open |
| `message_sending` | 出站消息追加状态行 | 发送前拦截可修改内容（`message_sent` 为发送后 void 钩子无修改能力，不可用于状态行）；fail-open；检测已有状态行不重复；图片消息插在 MEDIA 指令前 |
| `subagent_spawned`【辅助】 | 台账建卡（source=acp） | 记录 label/resolvedModel/mode；ACP spawn 不派发此钩子，仅 lifecycle 流完整 |
| `subagent_progress`【辅助】 | 中途进度采集 | sessionId 不匹配帧丢弃+计数（防串台） |
| `subagent_ended`【辅助】 | 终态结算 | outcome 枚举 ok/error/timeout/killed/reset/deleted → 台账映射；未知枚举 fail-loud 记录原文；三路结算幂等 |

**三路终态结算**（治「钩子不触发任务卡 running」）：① agent events lifecycle 流（主）② subagent_ended 钩子（辅）③ lost-sweep 定时兜底。三路写台账前先查状态，已终态则跳过（幂等）。

**插件代际 retain 防御**（旧插件两次事故的治本经验）：宿主每个 agent turn 可能 retain 新插件实例，任何跨实例去重/防重发**必须落盘 claim-then-send**（先写持久化标记再动作），禁止依赖实例内存态。

### 2.3 派单通道：官方 ACP 为主

```
oc_run → 标签解析 → 确认闸门 → sessions_spawn(runtime:"acp", agentId, cwd, label)
       → opencode adapter（acpx 后端）→ opencode serve 会话
```

- 插件返回 spawn 计划由宿主执行（thinShell 模式），插件不代跑进程——与官方子智能体体系并轨，台账靠 lifecycle 流+钩子采集
- headless 兜底：serve 不可用或 ACP 通道故障时降级 `opencode run -p --format json`，解析 JSON 事件流（`--json` 参数不存在，实测 CLI help；退出码仅 0/1 不可信，必须解析事件流）
- 权限应答：headless 权限请求默认 reject 的坑 → 用 `POST /api/session/{id}/permission/{req}/reply` 程序化应答；标签 confirm=required 的任务转人工批准

### 2.4 通知链路

- `notifyCommand` 配置 shell 命令，env 注入 `HB_TASK_ID/HB_TAG/HB_STATUS/HB_EXIT_CODE/HB_DURATION/HB_LOG_FILE`
- 微信送达失败重试 2 次 → 仍失败落盘 `<dataDir>/pending-notifies/`，下次 tick 补发
- 日报/告警共用 `dedup.ts` 的 claim-then-send 原语

## 3. opencode 交互层设计

### 3.1 通道选择与降级

```mermaid
flowchart LR
    A[管理操作请求] --> B{serve :4096 健康?}
    B -- 是 --> C[HTTP API 主通道]
    B -- 否 --> D{操作有 CLI 等价?}
    D -- 是 --> E[CLI 兜底 + 结果标注降级]
    D -- 否 --> F["显性报错: serve 不可用"]
    C --> G{响应含 experimental?}
    G -- 是 --> H[结果标注 experimental 不稳]
```

- 健康判定 = HTTP 200 + `/api/info` 版本返回（进程存活≠服务可用；GET /session 返回 SPA HTML 的假阳性教训）
- CLI 兜底统一走 `cli.ts`：spawn + JSON 输出解析 + 超时（内网链路慢，默认 120s，禁 30-40s 误杀）

### 3.2 五步写配置流程（D1/D2/D7 共用，API 配置类写专属；D4 资产文件写走 §3.3 专属流程）

```
读(GET /api/config) → 改(内存 patch) → 校验(JSONC 语义解析+schema 比对)
→ 写(PATCH /api/experimental/config，写前自动 .bak.<ts>)
→ reload(POST /api/location/reload) + 读回验证(比对生效值)
```

任一步失败即中止并回滚提示，绝不裸改文件（铁律#69/#77：falsetrue 事故与 crash loop 29.5h 事故的制度化防御）。

### 3.3 资产域文件写（API 只读边界）

- 写 = `.opencode/{agent,command,skills}/` 文件操作：dry-run 默认（输出将变更文件清单）→ apply 写入 → 只读 API（GET /api/agent 等）比对验证
- 写前备份原文件到 `<dataDir>/asset-backup/<ts>/`；幂等：内容 hash 相同跳过
- cwd 边界：分发目标必须显式 workspace，禁止「猜目录」；可见性自检按 workspace 分别验证

### 3.4 已知坑防御清单（pitfalls.ts 集中实现）

| # | 坑 | 防御 |
|---|-----|------|
| 1 | `mcp list` 假阴性 | 健康结论以实跑一次工具调用为准 |
| 2 | cwd 决定命令加载 | 资产可见性按 workspace 验证；派单 cwd 显式传 |
| 3 | config 裸改炸配置 | 五步写流程强制 |
| 4 | headless 权限默认 reject | permission reply API / 确认档转人工 |
| 5 | npm 同名 bin 卸载连带符号链接 | plugin update/remove 后校验 `opencode --version` 与 bin 链接 |
| 6 | 宿主包装工具返回值 | 钩子取值按 {content,details} 结构防御 |
| 7 | SQLite WAL 未 checkpoint 查询漏数据 | 台账查询前确认 checkpoint；定时 checkpoint |
| 8 | experimental 端点不稳 | 调用结果标注 experimental；关键路径不依赖 |

## 4. 数据结构设计

### 4.1 标签登记表（tags.yaml）

```yaml
version: 1
tags:
  wb-dev:
    description: 开发工作台编码任务
    cwd: ~/workspaces/dev-ws     # 必填其一：cwd 或 inherit: global
    timeout: 30m                            # 支持 30m/1h/纯毫秒
    model: tencenttokenplan/glm-5.3-flash   # 可省略=全局默认
    agent: coder                            # 可省略=null 通用人格
    confirm: auto                           # auto | required
    env: {}                                 # 附加环境变量（可选）
defaults:
  timeout: 10m
  confirm: auto
```

**校验规则**（加载时强制，违规则插件启动告警、标签拒用）：
- 标签名 `[a-z0-9-]{2,32}`；总数 ≤9（防鸡肋纪律）
- 每标签至少绑定一个行为差异（cwd/timeout/model/agent/confirm 与 defaults 不同）
- agent 引用必须存在于该标签 cwd 对应 workspace 的 agent 盘点清单（启动时按 workspace 粒度 GET /api/agent 校验，不跨 workspace 误配）
- timeout 解析失败即报错，不静默取默认

### 4.2 台账 SQLite schema（ledger.db）

```sql
-- 任务主表
CREATE TABLE task (
  id          TEXT PRIMARY KEY,        -- hboc_<ts>_<rand>
  tag         TEXT,                    -- 标签名（管理写操作为 'mgmt:<domain>'）
  agent       TEXT,                    -- 执行人格
  cwd         TEXT,
  model       TEXT,
  title       TEXT,                    -- 任务书摘要
  status      TEXT NOT NULL,           -- running|success|failed|timeout|lost|pending-confirm
  source      TEXT NOT NULL,           -- acp|headless|exec|manual|mgmt
  session_id  TEXT,                    -- opencode/官方会话 id
  pid         INTEGER,                 -- 兜底进程 pid（headless）
  exit_code   INTEGER,
  error_text  TEXT,
  cost_tokens INTEGER,
  started_at  INTEGER, ended_at INTEGER, duration_ms INTEGER,
  meta        TEXT                     -- JSON：参数快照/降级标注/experimental 标注
);
CREATE INDEX idx_task_status ON task(status);
CREATE INDEX idx_task_tag ON task(tag, started_at);

-- 事件流水
CREATE TABLE task_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES task(id),
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,              -- spawned|progress|result|alert|confirm|mgmt
  payload TEXT                     -- JSON
);
CREATE INDEX idx_event_task ON task_event(task_id, ts);

-- mailbox（pull-only，跨重启持久）
CREATE TABLE message (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corr_id TEXT,                    -- 关联任务/前序消息（retryOf 链）
  from_agent TEXT, to_agent TEXT,
  kind TEXT NOT NULL,              -- progress|result|notify|confirm-request
  body TEXT NOT NULL,              -- JSON
  created_at INTEGER,
  consumed_at INTEGER              -- 消费标记（pull-only）
);
```

- 保留策略：task_event 30 天清理；task 永久（量小）；message 消费后 7 天清理且存量上限 20 条滚动（两约束并存，与功能设计文档 §1.7 口径一致）
- 标识口径：系统内部合成任务 tag=`__system__`；管理域写操作 tag=`mgmt:<domain>` 且 source=mgmt——两套标识各司其职，日报聚合排除 `__system__`
- WAL 模式 + 每小时 checkpoint（lost-sweep 顺带执行）

### 4.3 agent 注册视图（不落盘，运行时聚合）

agent 定义真源在 opencode（`.opencode/agent/*.md` frontmatter），插件**不复制定义**，只维护引用关系：

```
AgentRef { name, sourceWorkspace, mode, toolsWhitelist[], consumedBy: tag[]|command[] }
```

孤儿审计 = 盘点 AgentRef ∖ (标签登记表引用 ∪ 命令正文引用)。

## 5. 配置结构设计

### 5.1 插件 configSchema（openclaw.json → plugins.entries.harness-bridge-opencode.config）

```jsonc
{
  "dataDir": "~/.openclaw/harness-bridge-opencode",     // 台账/日志/标记
  "tagsFile": "",                                        // 标签登记表路径覆盖
  "globalWorkspace": "~/workspaces/opencode",    // cwd 最终兜底
  "defaultTimeoutMs": 600000,
  "confirm": {
    "default": "auto",                                   // auto|required
    "destructive": "required",                           // 破坏性操作固定 required
    "autoAllowList": [                                   // 低风险白名单（自动放行）
      "config.read", "status", "session.list", "session.export",
      "assets.inventory", "assets.visibility-check", "mcp.probe"
    ]
  },
  "notifyCommand": "",                                   // 完成通知 shell（env 注入）
  "successNotifyMinDurationMs": 60000,
  "statusLineEnabled": true,
  "taskboardFile": "~/jarvis/taskboard.md",
  "turnPrepareEnabled": true,
  "dailyReport": { "enabled": true, "hour": 21 },
  "eventRetentionDays": 30,
  "sampler": { "enabled": false, "archiveDays": 7 },
  "opencode": {
    "serveUrl": "http://127.0.0.1:4096",
    "auth": "env:OPENCODE_SERVER_PASSWORD",              // 凭证引用，不落明文；读取三级链见下
    "cliTimeoutMs": 120000
  },
  "alertRetry": { "max": 2, "backoffMs": 5000 }
}
```

设计要点：
- **serve 凭证读取三级链**（审计 P1-1）：`env:OPENCODE_SERVER_PASSWORD` → 读 ~/.config/opencode/service.json 兜底 → 仍取不到显性报错。密码注入在 serve 的 LaunchAgent plist，网关进程 env 取不到是常态（12-09 修复同款教训）；同时网关 env.vars 同步配置该变量作双保险
- **凭证不落配置**：auth 值支持 `env:` 前缀引用环境变量，配置文件零明文
- **session.export 白名单附条件**：export 输出经字段白名单+脱敏过滤后才返回（数据外流面防御），过滤未实现前该操作不入白名单
- **路径 env 化**：支持 `~` 展开与 `$VAR` 引用，禁写死（owner 12-08 规约）
- configSchema 与 src/config/schema.ts 同源：schema.ts 为唯一手写真源，manifest 由 scripts/gen-manifest.ts 生成（防两处漂移）

### 5.2 与 opencode 配置四层的关系

插件**只通过 API/五步流程**触达 opencode 配置，自身配置与 opencode 配置严格分离：

| 层 | 归属 | 插件动作 |
|----|------|---------|
| ~/.config/opencode/opencode.jsonc | opencode 全局 | D7 读/patch（五步） |
| <workspace>/opencode.json | 工作区 | D7 漂移检测对象 |
| <workspace>/.opencode/ | 目录资产 | D4 文件分发 |
| ~/.config/opencode/service.json | serve 凭证 | D6 密码轮换（轮换后同步 plist 提示） |

## 6. 安全与容错设计

### 6.1 权限分级（三层闸门）

```
第1层 标签 confirm 档        → 派单类操作（auto/required）
第2域 confirm.autoAllowList  → 管理类操作白名单（只读/低风险自动）
第3层 destructive=required   → 删除/重启/轮换/移除类，一律chat approval
```

确认请求走 mailbox（kind=confirm-request）+ chat notification，批准后任务从 pending-confirm 恢复；超时 24h 自动取消并留痕。

### 6.2 脱敏红线

- 凭证字段输出只留尾 4 位（redact.ts 统一出口）
- auth export 类操作：明文只允许写入凭证中心路径，工具返回值永远脱敏
- 台账 meta 不存任务书全文中的敏感段（派单时the assistant侧已按纪律脱敏，插件再做一层扫描兜底）

### 6.3 容错原则

- **fail-open**：状态行/turn-prepare/日报等观测类钩子失败不阻断主流程
- **fail-loud**：派单/写配置/资产分发等动作类失败必须显性报错+告警，禁止吞错（10-13 吞错专项的制度化）
- **幂等**：终态结算/日报/通知全部 claim-then-send 或状态前置检查
- **降级有序**：HTTP→CLI→显性报错，每级降级在结果与台账中标注

## 7. 与 JEV 决策层的未来挂点（预留，不实现）

标签解析入口预留 `confidence` 字段：未来 L3 决策层（deepseek-flash logprobs 单 token 标签）输出置信度，高置信自动选标签路由、低置信转the assistant显式判断。本期只留接口形状，不引入依赖。
