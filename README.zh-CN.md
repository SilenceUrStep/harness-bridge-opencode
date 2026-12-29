# harness-bridge-opencode

OpenClaw 插件 —— 面向 [opencode](https://opencode.ai) 的管理层 + 任务编排层。

前身为 [`openclaw-plugin-harness-bridge`](https://github.com/SilenceUrStep/openclaw-harness-bridge)（已冻结于 0.5.0）。本项目全新重写，旧仓仅作经验参照。

> **状态：P0 开发中。** 设计文档随各交付批次逐步落入 `docs/`。

## 核心能力

- **编排域**：标签驱动派单——标签登记表自动补全派单参数（cwd / timeout / agent / 确认档），经 OpenClaw 官方 ACP 通道执行，serve 不可用时降级 `opencode run --format json` headless 兜底。
- **统一台账**：派单与管理写操作全部进 SQLite 台账；微信状态行、失败告警、日报、Control UI 卡片同源消费。
- **D1-D7 管理域**：模型凭证 / MCP / 插件 / 资产（agent/command/skill/rules）/ 会话 / 服务 / 配置，基于 opencode HTTP API（166 端点），写操作五步流程（读→改→校验→写→reload+读回验证），破坏性操作默认确认档。
- **坑防御**：mcp list 假阴性、cwd 决定命令加载、npm 同名 bin 卸载连带、headless 权限默认 reject、配置裸改等已知坑的防御集中实现。

## 许可

MIT
