# harness-bridge-opencode 工程结构文档

> 版本 v0.3 · 2026-12-27 · 三路审计修订版（P0×5/P1×10/P2 项已合入）· 配套《功能设计文档》《技术设计文档》
> 定位：仓库布局、模块职责、构建/测试/部署/发布全流程。全新重写，不从旧仓裁剪（owner 12-23 拍板），旧仓（openclaw-harness-bridge，已冻结 0.5.0）只作经验参照。

---

## 1. 仓库基本信息

| 项 | 值 |
|----|-----|
| 仓库名 | `harness-bridge-opencode`（GitHub，✅ owner 12-29 拍板，与 manifest id 同名） |
| manifest id | `harness-bridge-opencode`（仓库名 = manifest id，安装目录同名） |
| 语言 | TypeScript（ESM），Node ≥24 |
| 许可 | MIT |
| 安装形态 | OpenClaw 插件（`~/.openclaw/extensions/harness-bridge-opencode`） |
| 被管对象 | opencode v2.x（@opencode/cli，serve :4096） |
| 前任 | openclaw-plugin-harness-bridge（0.5.0 冻结，README 标注继任项目） |

> 五项拍板（owner 2026-12-29 全部落定）：①11 工具保留不合并；②破坏性默认确认+低风险白名单；③旧插件 P4 前并存、P0 部署时禁用其钩子；④仓库名 harness-bridge-opencode；⑤首批复用在链 5 个 agent。全部按本文档已写方案执行，无待确认项。

## 2. 目录结构（终态）

```
harness-bridge-opencode/
├── openclaw.plugin.json        # 插件 manifest：id/configSchema/contracts.tools（工具名字符串数组，非完整定义）/activation/dashboard
├── package.json                # harness-bridge-opencode，peerDep openclaw>=2026.12
├── tsconfig.json               # ESM + NodeNext
├── vitest.config.ts
├── LICENSE                     # MIT
├── README.md / README.zh-CN.md
│
├── src/
│   ├── index.ts                # 插件入口：register() 装配全部模块
│   │
│   ├── config/                 # 配置层
│   │   ├── schema.ts           # configSchema 的 TS 类型 + typebox 定义（与 manifest 同源生成）
│   │   ├── tags.ts             # 标签登记表加载/校验/合并（显式>标签>全局）
│   │   └── defaults.ts         # 全局默认值
│   │
│   ├── core/                   # 核心域（不触达 opencode 与网络；本地存储 SQLite/落盘标记除外；纯逻辑重点单测）
│   │   ├── types.ts            # 全局类型：TaskRecord/TagSpec/AgentSpec/ConfirmPolicy…
│   │   ├── ledger.ts           # 台账：SQLite（task/task_event/message 三表）+ WAL + checkpoint
│   │   ├── tag-resolver.ts     # 标签解析：参数合并优先级、未知标签报错、cwd 兜底标注
│   │   ├── confirm-gate.ts     # 确认档闸门：auto 直通 / required 挂起等批准
│   │   ├── dedup.ts            # claim-then-send 幂等原语（日报/通知共用）
│   │   └── redact.ts           # 输出脱敏（凭证尾4位/路径归一）
│   │
│   ├── opencode/               # opencode 交互层（被管对象封装）
│   │   ├── client.ts           # serve HTTP 客户端（Basic Auth、超时、降级判定）
│   │   ├── cli.ts              # CLI 兜底通道（spawn opencode <sub>，JSON 输出解析）
│   │   ├── endpoints/          # 166 端点按域分组封装
│   │   │   ├── session.ts      # 会话域（含 permission reply 程序化应答）
│   │   │   ├── credential.ts   # 凭证域
│   │   │   ├── mcp.ts          # MCP 域
│   │   │   ├── plugin.ts       # 插件域
│   │   │   ├── asset.ts        # 资产域（只读 API + 文件系统写）
│   │   │   ├── config.ts       # 配置域（五步写流程实现）
│   │   │   ├── service.ts      # 服务域
│   │   │   └── experimental.ts # automation/machine/worktree 等实验端点
│   │   ├── health.ts           # 真跑探活（MCP 实调一次工具；serve HTTP 实测）
│   │   └── pitfalls.ts         # 已知坑防御集中地（mcp list 假阴性/cwd 加载/npm bin 符号链接校验）
│   │
│   ├── runner/                 # 派单执行层
│   │   ├── acp-spawn.ts        # 官方 ACP 通道：组装 sessions_spawn 计划（agentId/cwd/timeout）
│   │   ├── headless.ts         # headless 兜底（opencode run -p --format json，JSON 事件流解析；--json 参数不存在）
│   │   └── retry.ts            # 超时终止 + 重叠防御 + 重试降级
│   │
│   ├── tools/                  # 11 个 oc_* 工具实现（每个文件一个工具）
│   │   ├── oc-status.ts  ├── oc-config.ts  ├── oc-model.ts
│   │   ├── oc-auth.ts    ├── oc-mcp.ts     ├── oc-plugin.ts
│   │   ├── oc-assets.ts  ├── oc-session.ts ├── oc-service.ts
│   │   ├── oc-run.ts     └── oc-tasks.ts
│   │
│   ├── hooks/                  # OpenClaw 生命周期钩子
│   │   ├── turn-prepare.ts     # agent_turn_prepare：任务清单注入（2s 超时保护）
│   │   ├── statusline.ts       # message_sending：状态行追加（发送前拦截可修改；fail-open）
│   │   ├── subagent-events.ts  # spawned/progress/ended 三钩子（辅助通道）：台账采集+三路结算
│   │   └── workboard.ts        # Workboard 投影（P3）：建卡/状态同步
│   │
│   ├── observability/          # 观测面
│   │   ├── alert.ts            # 失败告警+送达兜底重试
│   │   ├── daily-report.ts     # 21:00 日报（claim-then-send）
│   │   ├── notify.ts           # notifyCommand 封装（env 注入）
│   │   └── sampler.ts          # 可选进程内采样（默认关）
│   │
│   ├── lifecycle/              # 生命周期
│   │   ├── doctor.ts           # 自检：serve/台账完整性/标签表/agent 孤儿
│   │   ├── lost-sweep.ts       # 僵尸任务清扫（pid 消失→lost）
│   │   └── retention.ts        # task_event 30 天清理 + 归档轮转
│   │
│   └── ui/                     # UI 融合层（P2/P3）
│       ├── dashboard.ts        # dashboard widget 数据绑定与聚合
│       └── panel.ts            # Panel/Action 注册（只读）
│
├── params/                     # 模型参数字典 JSON（继承 model_sync 字典）
├── scripts/
│   ├── gen-manifest.ts         # manifest 由 src/config/schema.ts 生成（防两处漂移）
│   ├── deploy.sh               # 构建+测试+rsync 到 extensions（全量源码+产物，铁律#76）
│   └── smoke.sh                # 部署后冒烟：探活+echo 派单+状态行
├── docs/                       # 本三份文档 + RFC + config-reference
├── tests/                      # vitest，目录镜像 src/
│   ├── core/  ├── opencode/  ├── runner/  ├── tools/
│   ├── hooks/  ├── observability/  └── lifecycle/
└── reports/                    # 测试/审计报告（gitignore 可选）
```

> 注：不设 adapters/ 目录——12-23 拍板 adapter 退役、capabilities 只留声明；未来非 opencode harness 回归时再评估引入。

## 3. 模块依赖规则（单向，禁止反向）

```
tools/ ──► runner/ ──► opencode/ ──► core/     （派单类工具：oc_run/oc_tasks）
tools/ ──► opencode/ ──► core/                （管理域工具：其余 9 个，直连不经 runner）
  │            │            │
  └────────────┴────────────┴──► config/（类型与标签表）
hooks/ ──► core/（ledger/dedup）+ observability/
observability/ ──► core/
lifecycle/ ──► core/ + opencode/
ui/ ──► core/（只读聚合）
```

- `core/` 不触达 opencode 与网络（本地存储 SQLite/落盘标记除外），可独立单测、可被 hooks 复用
- `opencode/` 是唯一允许触达 opencode（HTTP/CLI/文件系统）的层
- `tools/` 只做参数校验与编排，业务逻辑下沉；派单类（oc_run/oc_tasks）经 runner/，管理域工具直连 opencode/

## 4. 构建与质量流程

| 命令 | 作用 |
|------|------|
| `npm run build` | tsc 编译到 dist/ |
| `npm run plugin:build` | build + `openclaw plugins build --entry ./dist/index.js` |
| `npm run plugin:validate` | build + `openclaw plugins validate`（manifest/contracts 校验） |
| `npm test` | vitest 全量（目标基线 ≥300 用例，对齐旧插件 345 的量级） |
| `npm run deploy` | build + test + rsync 全量（源码+dist+params，排除 node_modules/.git/tests/docs）到 `~/.openclaw/extensions/harness-bridge-opencode/` |
| `npm run smoke` | 部署后冒烟：oc_status 探活 + echo 派单 + 状态行验证 |

**质量门禁**（每期交付必过）：
1. 全量单测通过；2. `plugin:validate` 通过；3. 部署后 smoke 通过；4. 关键结论the assistant亲验（不轻信子代理报告）；5. 脱敏扫描（无硬编码凭证/路径 env 化）。

## 5. 版本与分支策略

| 项 | 规则 |
|----|------|
| 分支 | `main`（可发布）+ 特性分支；main 保持可构建可测 |
| 版本号 | package.json 与 manifest version 同步；P0 交付 = 0.1.0，每期 +0.1 |
| 提交格式 | `<域>: <说明>`（如 `runner: 标签解析兜底标注`）；git 身份 = `SilenceUrStep <SilenceUrStep@users.noreply.github.com>`（repo 级配置，owner 12-29 拍板：公开仓用 git 用户名身份、不暴露真名/公司邮箱；internal repos keep their own identity policy） |
| 发布 | ClawHub 发布用 `clawhub package publish` 命令（旧仓沉淀口径）；发布前脱敏复查 + README 双语 |
| 部署 | deploy 脚本全量同步（源码+产物），网关重启需owner单独批准（chat interruption 1-3 分钟） |

## 6. 与旧插件的关系

| 维度 | 处理 |
|------|------|
| 代码 | 全新重写，不裁剪旧仓；旧仓经验以「设计决策+测试用例」形式继承 |
| 运行实例 | P0-P3 期间两插件并存（工具名 oc_* 与 harness_* 不冲突）；P4 切换：新插件验证通过 → 旧插件 disable → 重启网关（单独批准） |
| 钩子并存策略 | 新插件 P0 部署时，旧插件经配置开关禁用钩子类功能（statusLineEnabled/alert/dailyReport/turnPrepare 置 false，保留工具面）——防双状态行/双告警/双日报/双回合注入；claim-then-send 只防同插件跨代际双发，防不了跨插件双发。因旧插件 turn-prepare 与日报被禁用，新插件 turn-prepare 提前至 P0、日报提前至 P1 交付，防功能空窗 |
| 数据 | 台账 ledger.db 新建独立文件（不迁移旧数据，旧台账只读保留在旧插件数据目录备查） |
| taskboard.md | 共用同一文件（同一份真相），状态行合并逻辑对齐 |
| 配置 | 新插件 configSchema 独立；旧插件退役时其 openclaw.json entries 条目一并清理（防半截清理，铁律#77 同族） |

## 7. 数据与日志落位

| 内容 | 路径 | 说明 |
|------|------|------|
| 插件数据目录 | `~/.openclaw/harness-bridge-opencode/` | ledger.db / 任务日志 / sent 标记 / 归档 |
| 标签登记表 | `~/.openclaw/harness-bridge-opencode/tags.yaml` | 可由 configSchema 的 tagsFile 覆盖 |
| 任务日志 | `<dataDir>/logs/<taskId>.log` | 派单 stdout/stderr 与事件流 |
| 插件自身日志 | `~/jarvisLogs/jarvis-tools.log` | 统一日志体系（jlog 格式，模块名 hb-opencode） |
| 临时产物 | `~/jarvis/tmp/` | the assistant产出规约；插件运行时不写 tmp |
