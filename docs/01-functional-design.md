# harness-bridge-opencode 功能设计文档

> 版本 v0.3 · 2026-12-27 · 三路审计修订版（P0×5/P1×10/P2 项已合入；审计报告：reports/2026-12-26-hbo-docs-tri-audit.md）
> 依据：架构设计稿 v0.2 + opencode 能力边界清单（166 端点实测）
> 定位：讲清插件**每个功能做什么、通过什么载体操作、走哪条链路、哪里有闸门**。技术实现细节见《技术设计文档》，目录与构建见《工程结构文档》。

---

## 0. 功能全景

插件 = **opencode 单 harness 专精管理层 + 派单编排层 + UI 融合层**，共三大功能面、11 个 OpenClaw 工具、4 类 UI 载体：

```
┌─────────────────────────────────────────────────────────┐
│                    owner / the assistant（用户面）                  │
│   微信（状态行/告警/日报/确认）  Control UI（只读面板）      │
└──────────────┬──────────────────────────┬───────────────┘
               │                          │
┌──────────────▼──────────────────────────▼───────────────┐
│              harness-bridge-opencode 插件                 │
│  ┌─────────────┐ ┌──────────────┐ ┌──────────────────┐  │
│  │ 编排域       │ │ 管理域 D1-D7 │ │ UI 融合层         │  │
│  │ oc_run      │ │ oc_config    │ │ dashboard widget │  │
│  │ oc_tasks    │ │ oc_model     │ │ Workboard 投影   │  │
│  │ 标签登记表   │ │ oc_auth      │ │ Panel 入口       │  │
│  │ agent 联动  │ │ oc_mcp       │ │ （全部只读）      │  │
│  │ 台账/状态行  │ │ oc_plugin    │ │                  │  │
│  │ 告警/日报   │ │ oc_assets    │ │                  │  │
│  │             │ │ oc_session   │ │                  │  │
│  │             │ │ oc_service   │ │                  │  │
│  │             │ │ oc_status    │ │                  │  │
│  └──────┬──────┘ └──────┬───────┘ └────────┬─────────┘  │
└─────────┼───────────────┼──────────────────┼────────────┘
          │               │                  │
┌─────────▼───────────────▼──────────────────▼────────────┐
│              opencode v2.4.5（被管对象）                   │
│  serve :4096 HTTP API（166 端点）· CLI 18 子命令           │
│  .opencode/ 目录资产（agent/command/skill，文件级写）       │
│  opencode.db（会话数据）· opencode.jsonc（配置）           │
└──────────────────────────────────────────────────────────┘
```

**载体分工总表**（每个功能通过哪些载体触达）：

| 载体 | 归属 | 说明 |
|------|------|------|
| `oc_*` 工具 ×11 | 本插件 | the assistant（AI）在会话中调用的操作入口 |
| Control UI dashboard widget | 本插件声明 | 台账统计卡片，只读 |
| Control UI Workboard 投影 | 本插件写官方 Workboard | 派单任务卡片，状态同步 |
| Control UI Panel/Action | 本插件声明 | 会话页「查看任务台账」入口，只读 |
| chat status line | 本插件钩子 | 出站消息追加后台任务摘要 |
| 微信告警/日报/确认 | 本插件钩子+notifyCommand | 失败告警、21:00 日报、破坏性操作确认 |
| opencode CLI | opencode 原生 | API 不可用时的降级通道 |
| opencode serve HTTP API | opencode 原生 | 管理操作主通道 |
| 文件系统（.opencode/） | opencode 原生 | 资产域唯一写通道（API 只读） |

---

## 1. 编排域（核心功能面）

### 1.1 标签驱动派单（oc_run）

**功能**：the assistant下派编码/审计/测试等任务给 opencode，插件按标签自动补全派单参数，经官方 ACP 通道执行，全程进台账。

**涉及载体**：插件工具 `oc_run` → OpenClaw 官方 `sessions_spawn(runtime:"acp")` → opencode serve；ACP 通道故障时降级 headless 兜底（`opencode run --format json`，见技术设计文档 §2.3）。

**演进脉络**（v0.2 §3.1 三代演进，承接自旧插件）：

| 代 | 机制 | 遗留问题 |
|----|------|---------|
| v0.4 | taskType 只做 harness 级路由，不选目录 | cwd 靠人记，漏传事故（12-20 thinShell 漏 cwd） |
| v0.5 | thinShell 派单 + 官方 ACP 通道并轨 | 派单参数靠人记易漏、adapter capabilities 与路由耦合 |
| 本插件 | 标签一等公民驱动路由 + agent 三级联动（§6） | adapter 退役，capabilities 只留声明 |

**参数合并优先级**：AI 显式指定 > 标签默认 > 插件全局默认。标签是兜底不是枷锁。

**标签登记表**（插件配置文件，YAML，一处维护）：

| 标签 | cwd | timeout | agent | confirm | 用途 |
|------|-----|---------|-------|---------|------|
| wb-dev | ~/workspaces/dev-ws | 30m | coder | auto | 开发工作台编码 |
| wb-test | ~/workspaces/test-ws | 30m | tester | auto | 测试工作台任务 |
| audit | ~/workspaces/dev-ws | 20m | auditor | auto | 审计（只读 agent） |
| prod-ops | ~/workspaces/opencode | 15m | null | required | 生产相关，须owner确认 |

**派单全流程**：

```mermaid
sequenceDiagram
    participant L as owner
    participant J as the assistant
    participant P as 插件(oc_run)
    participant G as OpenClaw官方ACP
    participant O as opencode

    L->>J: 下任务（自然语言）
    J->>J: 打标签+写任务书
    J->>P: oc_run(tag, task, 显式参数?)
    P->>P: 查登记表补全 cwd/timeout/model/agent/confirm
    P->>P: 确认档闸门（required→微信等批准）
    P->>G: sessions_spawn(runtime:acp, agentId, cwd)
    G->>O: ACP 会话执行
    O-->>G: task.progress 中途汇报
    G-->>P: progress 事件（lifecycle 流为主，钩子辅助）
    P-->>J: 状态行/进度推送
    O-->>G: task.result 终态回传
    G-->>P: 终态相位（lifecycle 流为主，钩子辅助）
    P->>P: 台账结算+告警判定
    P-->>L: chat notification（成功≥阈值/失败必推）
    J->>J: 审核验证关键结论
    J-->>L: 汇报结果
```

**功能点明细**：
- 标签解析与校验：未知标签显性报错并列出可用标签（不静默兜底）
- cwd 路由：显式传 cwd 覆盖标签值；未传且标签未配 → 用 globalWorkspace 兜底并在结果中标注「兜底目录」
- agent 注入：标签绑定 agent 名，spawn 时传 agentId；agent 不存在显性报错
- 确认档：`auto` 直接跑；`required` 返回确认请求，ownerchat approval后继续（复用旧插件 ask 通道）
- 超时：标签 timeout 兜底；超时后原进程终止 + 台账标 timeout + 告警
- 重试防御：同任务重叠派单轻量防御（同 tag+任务指纹 running 中则拒绝并提示）

### 1.2 任务台账与查询（oc_tasks）

**功能**：所有派单与管理写操作的统一台账，跨会话可查，是状态行/告警/日报/UI 卡片的唯一数据源。

**涉及载体**：插件工具 `oc_tasks`；SQLite（ledger.db，插件数据目录）；dashboard widget 供数。

**功能点明细**：
- 查询维度：按状态（running/success/failed/timeout/lost/pending-confirm）、按标签、按 agent、按时间窗、按来源（acp/headless/exec/manual/mgmt）
- 单任务详情：任务书摘要、参数快照、进度事件流、结果回传、耗时、token 成本
- 台账自动登记：派单（oc_run）自动写入；管理域写操作（D1-D7 的写）也记台账，可审计
- 僵尸清扫：定时扫描 pid 消失/钩子未结算的 running 记录，标 lost 附原因（继承旧插件 lost-sweep）
- 事件保留：task_event 流水默认保留 30 天，超期自动清理

### 1.3 chat status line（出站钩子）

**功能**：the assistant每条出站消息末尾自动追加「后台任务」状态行，owner不问也知道在跑什么。

**涉及载体**：插件 message_sending 出站钩子（发送前拦截、可修改消息内容；`message_sent` 为发送后 void 钩子无修改能力，不可用于状态行——审计 P0-1 实锤）；台账 + taskboard.md 双源。

**功能点明细**：
- 汇总格式：`[harness-bridge-opencode] 当前后台任务 N 个：- 任务名（状态·时长）…`，超 5 条折叠
- 双源合并：台账 running + taskboard.md「进行中」段，去重后输出
- 失败不阻断：状态行生成异常时静默跳过（fail-open），不影响消息本身
- 手写状态行不重复：检测消息已含状态行则跳过

### 1.4 失败告警与完成通知

**功能**：任务失败 1 分钟内微信告警；成功且耗时≥阈值推完成通知。

**涉及载体**：subagent_ended 钩子 + notifyCommand 配置（shell 命令，env 注入任务上下文）。

**功能点明细**：
- 失败必推（timeout/error/killed 全推），成功按 `successNotifyMinDurationMs` 阈值（默认 60s）过滤短任务噪音
- 通知送达兜底重试：发送失败重试 2 次，仍失败落盘待补发（继承旧插件告警送达兜底）
- 通知内容：任务名/标签/状态/耗时/错误摘要/日志文件路径

### 1.5 每日日报

**功能**：每天 21:00 推送当日任务汇总（总数/成功/失败/成本），单条不重复。

**涉及载体**：插件内定时器 + 持久化 sent 文件。

**功能点明细**：
- claim-then-send 去重：每次发送前重读持久化标记文件，先写标记再发送——跨插件代际/跨重启幂等（旧插件两次重复发送事故的治本方案，必须继承）
- 并存期防双发：claim-then-send 只防同插件跨代际双发，防不了跨插件双发——旧插件日报/状态行/告警钩子在新插件 P0 部署时经配置禁用（见工程结构文档 §6 钩子并存策略）
- 数据源：台账当日聚合，排除 `__system__` 合成记录
- 聚合 exec/taskboard 数据源（旧插件挂账项，本期落地）

### 1.6 每回合任务清单注入

**功能**：the assistant每回合开始时自动获得当前后台任务清单，治「承诺了任务但回合里忘了跟进」。

**涉及载体**：agent_turn_prepare 钩子。

**功能点明细**：无 running 任务零注入；注入内容含任务 id/标签/状态/已耗时；钩子超时保护（超 2s 放弃，不拖慢回合）。

### 1.7 通信机制（task.progress / task.result / mailbox）

**功能**：长任务中途汇报进度、终态可靠回传、跨重启消息信箱。

**涉及载体**：subagent_progress / subagent_ended 官方钩子（主通道）+ 插件 message 表（mailbox，pull-only）。

**功能点明细**：
- progress：中途进度事件写台账 + 状态行更新；sessionId 不匹配的帧丢弃并计数（防串台）
- result：终态三路结算（钩子 + lifecycle 流 + 超时映射），幂等去重
- mailbox：notify 模式不过重启 → 落盘 message 表（pull-only，`oc_tasks --mailbox` 消费），存量上限 20 条滚动 + 消费后 7 天清理（与技术设计文档 §4.2 口径一致）

---

## 2. 管理域 D1-D7（opencode 完整管理面）

> 通用设计约束（七域共用）：
> ① API 优先、CLI 兜底（serve 不可用自动降级 CLI 并在结果中标注降级）
> ② 写操作五步流程：读→改→校验→写→reload+读回验证（适用于 D1/D2/D7 等 API 配置类写；D4 资产文件写走 dry-run→apply→只读比对专属流程，见技术设计文档 §3.3）
> ③ 破坏性操作默认确认档（chat approval），低风险白名单自动放行
> ④ 所有写操作进台账
> ⑤ 输出脱敏：凡涉凭证的字段只显示尾 4 位

### 2.1 D1 模型与凭证（oc_model / oc_auth）

| 功能点 | 载体 | 说明 |
|--------|------|------|
| provider/model 清单与健康 | GET /api/provider, /api/model | 含当前默认模型 |
| 默认模型切换 | PATCH /api/experimental/config + reload | 热生效，读回验证 |
| 模型清单同步 | 内化 tools/model_sync.py 能力 | discover/apply/switch 三命令；参数字典对齐 |
| 用量额度观测 | GET /api/experimental/usage/limits | 套餐额度监控，429 预警挂点 |
| 凭证 list/switch | GET /api/credential + CLI auth list/switch | 输出脱敏 |
| 凭证轮换 | POST/PATCH /api/credential | 完整可编程，明文只进凭证中心 |
| auth login/logout | CLI auth（OAuth/device flow） | 需人工参与，插件只发起并提示 |

### 2.2 D2 MCP 管理（oc_mcp）

| 功能点 | 载体 | 说明 |
|--------|------|------|
| MCP 清单与状态 | GET /api/mcp | 含连接状态 |
| **真跑探活** | 实际调用一次目标 MCP 工具 | 🔑 `mcp list` 假阴性坑的防御——健康结论以实跑为准 |
| 单 MCP 启停 | PUT/DELETE /api/experimental/mcp/{server} | 可编程 connect/disconnect |
| MCP 新增/删除 | 改 opencode.jsonc（五步写）+ reload | 配置层操作 |
| OAuth 流程 | /api/integration/*/connect/oauth | 发起后提示人工完成授权 |

### 2.3 D3 插件管理（oc_plugin）

| 功能点 | 载体 | 说明 |
|--------|------|------|
| 插件清单 | GET /api/plugin | 含加载状态 |
| 插件安装 | CLI plugin add / 文件落位 extensions | ⚠️ 安装后验证加载状态与 bin 符号链接（npm 同名 bin 坑防御） |
| 更新检查 | POST /api/plugin/check | 可挂定时任务，有新版→chat notification |
| 插件更新 | POST /api/plugin/update | 更新后验证符号链接（npm 同名 bin 坑防御） |
| 插件移除 | CLI plugin remove | ⚠️ 破坏性：先列清单→确认→执行 |

### 2.4 D4 资产管理（oc_assets）—— agent/command/skill

> 关键边界：资产 API 全只读，写操作走文件系统。本域 = 文件级分发 + 只读 API 校验。

| 功能点 | 载体 | 说明 |
|--------|------|------|
| 四类资产盘点（agent/command/skill/rules） | GET /api/agent, /api/command, /api/skill + 扫 .opencode/（含 rules/） | 按 workspace 分别盘点（cwd 决定加载） |
| 资产分发 | 文件写入 .opencode/{agent,command,skills}/ | dry-run 默认 → apply 才写 → 写后只读 API 比对验证；写前自动备份 |
| 命令可见性自检 | 按指定 cwd 列出可发现命令 | 「cwd 不对命令不加载」坑的自检工具 |
| agent 孤儿审计 | 盘点结果 × 标签登记表/命令引用交叉 | 没有消费者的 agent 列入孤儿清单，删除需确认 |
| 会话级 skill 注入 | POST /api/experimental/session/{id}/skill | 单会话临时挂 skill（不落盘） |

### 2.5 D5 Session 管理（oc_session）

| 功能点 | 载体 | 说明 |
|--------|------|------|
| 会话列表/详情 | GET /api/session, /api/session/{id} | 按 project 分 |
| 续接/分叉/压缩 | CLI -s / POST fork / compact | 断点重跑与爆窗治理 |
| 中断卡死会话 | POST /api/session/{id}/interrupt | 派单卡死的处置手段 |
| 会话回退 | POST revert/commit, /stage | 代码级回退 |
| 导入导出 | /api/experimental/session/{id}/export, import | 会话迁移备份；export 输出经字段白名单+脱敏过滤（数据外流面防御） |
| 会话移动/信箱/上下文 | /api/experimental/session/{id}/move, /inbox, /context | experimental 端点，调用结果标注不稳 |
| 批量归档清理 | DELETE /api/session/{id} | ⚠️ 破坏性：按年龄/大小生成清单→确认→执行；删除不可逆 |
| 磁盘观测 | opencode.db 体积与增长趋势 | 超阈值提醒 |

### 2.6 D6 服务进程管理（oc_service）

| 功能点 | 载体 | 说明 |
|--------|------|------|
| serve 健康探活 | GET /api/info + HTTP 200 | 版本/uptime；探活必须 HTTP 实测（进程在≠服务好） |
| service start/stop/restart | CLI service | ⚠️ restart 断所有在跑会话：先列受影响 running 任务→确认→执行 |
| 密码轮换 | CLI service set | 轮换后同步 service.json 并探活验证 |
| LaunchAgent 联动 | launchctl 查询 | 只查询不代管（系统级操作边界外） |
| 工作区注册 | GET /api/project, PATCH /api/project/{id} | workspace 清单管理 |

### 2.7 D7 基础设置（oc_config）

| 功能点 | 载体 | 说明 |
|--------|------|------|
| 配置读取 | GET /api/config | 含生效值（四层覆盖链合并后） |
| 配置写/patch | PATCH /api/experimental/config | 五步流程：读→改→JSONC 语义校验→写→reload+读回 |
| 写前备份 | 自动 .bak.<时间戳> | 每次写前 |
| 配置漂移检测 | 全局 vs 三工作区 diff | 12-20 拉齐工作的常态化工具 |
| reload 热生效 | POST /api/location/reload | 写后必须 reload 并验证 |

### 2.8 一站式状态（oc_status）

**功能**：一条命令返回 opencode 全景健康——serve 健康+版本+默认模型+MCP 状态+磁盘+running 任务数。the assistant排障第一入口。

**双档设计**（防真跑探活成本失控）：
- **快照档**（默认）：台账+缓存数据聚合，毫秒级返回，无副作用，可高频调用
- **probe 档**（显式 `--probe`）：才真跑 MCP 探活（实调一次工具，有副作用），探活结果缓存 10 分钟 TTL——高频入口不拖慢、排障时结论仍以实跑为准

### 2.9 扩展域承接（能力清单域 8/9，experimental）

能力边界清单的域 8（fs/VCS/PTY/worktree）与域 9（automation/machine）在工程层已有代码位（endpoints/experimental.ts），功能层承接如下：

- **worktree**：多任务隔离官方能力 → 编排域派单隔离选项（P2+ 按需）
- **automation**：opencode 内置定时任务 → 定时观测挂点（P2+ 按需）
- **machine**：远程机器管理 → 跨机 transport 官方挂点（远期，等节点池拍板）
- **fs/VCS/PTY**：不单独设工具，随资产域/派单场景按需暴露

原则：experimental 端点调用结果一律标注不稳，关键路径不依赖（坑防御 #8）。

---

## 3. UI 融合层（Control UI，全部只读）

**红线**：UI 只放只读展示；写操作一律留微信确认链路，不进 UI——避免面板绕过确认闸门。

| 档位 | 载体 | 功能 | 期 |
|------|------|------|-----|
| 档1 | dashboard widget（manifest `dashboard.dataBindings`） | 台账统计卡片：今日派单数/成功率/running 数/token 成本，数据经 Gateway RPC 读 ledger.db | P2 期实施 |
| 档2 | Workboard 投影 | 派单自动建卡片、完成/失败同步状态——UI 任务清单 = chat status line = taskboard.md = 同一份真相 | P3 期 |
| 档3 | Panel/Action（`uiCapabilities`） | 会话页加「查看该任务台账」入口 | P3 期 |
| 观望 | 自定义页面（`controlUi.entry`） | 完整管理操作台；走 experimental 开关，等转稳 | 不排期 |

> 注：档位编号（档1/档2/档3）与分期编号（P0-P4）独立，避免撞名误读。

**数据同源原则**：UI、chat status line、taskboard.md、日报四处消费同一份台账（ledger.db），不允许出现第二真相源。

---

## 4. 功能与分期对照

| 期 | 交付功能 | 量级 |
|----|---------|------|
| P0 | 编排域核心：标签登记表 + oc_run 派单闭环 + oc_status + oc_tasks + 台账 + 状态行 + 失败告警 + turn-prepare 注入 + lost-sweep 僵尸清扫 | 2-3 天 |
| P1 | D7 config + D1 model/auth + D6 service（管理三件套）+ 每日日报迁入 | 2 天 |
| P2 | D2 mcp + D3 plugin + D5 session + dashboard widget | 2 天 |
| P3 | D4 assets（agent 规范落地）+ Workboard 投影 + Panel + mailbox 迁入 | 3 天 |
| P4 | 旧插件退役切换（运行实例替换，需重启网关单独批准） | 0.5 天 |

**P0 前置条件**：①官方 ACP 通道端到端验证通过——✅ **12-29 实测通过**（真实 ACP 派单 4 秒完成、acp_sessions 记录 idle 零错误；注意 acpx 配置无 `agents.opencode.command` 覆盖、网关自 12-18 起未重启，通道即健康，12-26 故障未复现、定性瞬时/已消除；上线后按 oc_status probe 档常态化探活闭环）。⚠️ 曾有一版根因记录（acpx 默认 `npm exec opencode-ai acp` 拉起 v1.19.6 与 v2.4.5 schema 错位）经 12-29 核实与实况不符：无 command 覆盖且未重启即通过，该说法作废；②拍板项 5（首批 agent 清单，§6.3）——✅ owner 12-29 拍板：复用在链 5 个、不新造。

**分期漂移说明**（相对设计稿 v0.2，审计 P1-7）：状态行/告警/台账/turn-prepare 由 P3 前移至 P0——理由：并存期旧插件钩子类功能禁用（工程结构文档 §6），新插件必须在 P0 接住观测面，否则出现功能空窗；日报依赖管理域数据聚合，放 P1。

**验收口径**：P0 完成即能替旧插件干活（真实派单端到端 + 状态行 + 告警）；每期交付带单测与冒烟记录。

---

## 5. 防鸡肋与准入纪律（功能层约束）

1. **标签准入**：每个标签必须绑定至少一个行为差异（cwd/timeout/model/agent/confirm 至少占一样），总数 ≤9
2. **agent 准入**：先挂点后建 agent——新 agent 必须先确定被哪个标签或命令消费（防孤儿，12-15 盘点 13 个 agent 4 个孤儿的教训制度化）
3. **工具准入**：新工具须对应明确管理域，不设「万能工具」；工具数维持 11 个左右，超了先合并再新增
4. **孤儿审计例行化**：oc_assets 内置审计，定期跑，孤儿清单进日报

---

## 6. Agent 设计规范与三级上下文联动链

### 6.1 三级联动链（核心机制）

```
标签 → agent（人格 + 工具白名单）→ cwd（skills/自定义命令/MCP 按目录自动发现）→ 完整执行上下文
```

- **上下文按任务裁剪**：编码 agent 不背审计纪律、审计 agent 天然只读——token 更省、行为更准
- **权限边界长在架构里**：agent tools 白名单比标签 confirm 档再细一层，maker/checker 结构化
- **agent 可强制绑定 skill**：流程纪律从提示词约定升级为 agent 结构约束

### 6.2 agent 设计规范（对齐 opencode 原生 frontmatter，零侵入）

- 位置：`<workspace>/.opencode/agent/*.md`，markdown + frontmatter
- frontmatter：`mode`（主/子 agent）+ `tools` 工具白名单；正文 = 人格提示词；可强制绑定 skill
- 准入纪律：先挂点后建 agent——新 agent 必须先确定被哪个标签或命令消费（防孤儿，12-15 盘点 13 个 agent 4 个孤儿的教训制度化）
- 校验按 workspace 粒度：标签引用的 agent 必须存在于该标签 cwd 对应 workspace 的盘点结果，不跨 workspace 误配

### 6.3 首批 agent 清单（拍板项 5，✅ owner 12-29 拍板：先进行复用、不新造）

| agent | 来源 | 挂接标签 | 状态 |
|-------|------|---------|------|
| coder | dev-workbench | wb-dev | 在链，直接复用 |
| tester | test-workbench | wb-test | 在链，直接复用 |
| auditor | dev-workbench | audit | 在链，直接复用 |
| explorer | dev-workbench | （探索类，按需挂） | 在链 |
| es-log-agent | dev-workbench | （日志分析专项，按需挂） | 在链 |
| llm-expert | dev-workbench | — | 孤儿，待盘活或删除（12-15 盘点结论） |

不为本标签体系新造 agent；孤儿处置按 12-15 盘点口径执行。
