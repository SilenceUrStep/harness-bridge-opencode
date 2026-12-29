# harness-bridge-opencode

OpenClaw plugin — management and task-orchestration layer for [opencode](https://opencode.ai).

Successor of [`openclaw-plugin-harness-bridge`](https://github.com/SilenceUrStep/openclaw-harness-bridge) (frozen at 0.5.0). Fully rewritten from scratch; the predecessor is kept as a design-reference only.

> **Status: P0 in development.** Docs land in `docs/` as each batch is delivered.

## What it does

- **Orchestration domain** — tag-driven dispatch: a tag registry auto-fills dispatch parameters (cwd / timeout / agent / confirm level), executes through the official OpenClaw ACP channel, and falls back to `opencode run --format json` headless mode when serve is down.
- **Unified ledger** — every dispatch and every management write goes to a SQLite ledger; the WeChat status line, failure alerts, daily report, and Control UI widgets all consume this single source of truth.
- **D1–D7 management domains** — model/credential, MCP, plugin, assets (agent/command/skill/rules), session, service, and config management over the opencode HTTP API (166 endpoints), with a five-step write flow (read → patch → validate → write → reload+verify) and confirm-gated destructive operations.
- **Pitfall defenses** — battle-tested guards for known opencode traps: `mcp list` false negatives, cwd-based command loading, npm shared-bin symlink removal, headless default-reject permissions, and config bare-edit hazards.

## Design pillars

1. Tags are first-class: one tag decides who runs it (agent), where it runs (cwd), and how long (timeout).
2. UI stays read-only; every write goes through the WeChat confirmation chain.
3. Claim-then-send idempotency for anything that must fire exactly once.
4. Fail loud, never silent-swallow: errors are surfaced to the ledger and to alerts.

## License

MIT
