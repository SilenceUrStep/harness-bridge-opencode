# P0-2 交付报告：opencode 交互层 + runner 派单执行层 + 离线单测

> 交付批次：P0-2（任务书：~/jarvis/tmp/hbo-tasks/P0-2-opencode-runner.md）
> 日期：2026-12-29
> 验收结果：`npm run build` 零错误 ✅ · `npm test` 全绿 ✅（19 文件 / 287 用例，本批次新增 165）· 全部测试离线可跑 ✅ · 依赖规则审计通过 ✅

---

## 1. 范围与分层

按任务书范围实现 `src/opencode/`（唯一允许触达 opencode 的层）+ `src/runner/`（派单执行层）+ `tests/`（全离线）。未实现 tools/hooks/lifecycle（P0-3 批次）。

| 依赖 | 类型 | 用途 |
|------|------|------|
| node:fs/os/path/crypto/child_process | 运行 | 标准库（凭证三级链/指纹/子进程） |
| core/types.ts（P0-1） | 运行 | ResolvedDispatch（tag-resolver 产物）/ ChildProcessLike+SpawnImpl（本批次新增共享类型） |
| 无新增 npm 依赖 | — | 本批次零新增依赖 |

## 2. 模块清单

### src/opencode/（8 文件 + endpoints/ 9 文件）

| 文件 | 职责 | 关键导出 |
|------|------|----------|
| `client.ts` | serve HTTP 主通道客户端 | `OpencodeClient`（get/post/put/patch/delete/request）、`resolveServeAuth`（凭证三级链：显式注入→env:VAR→service.json→显性报错）、`ServeUnavailableError/ServeAuthError/ServeResponseError`、`isServeUnavailableError`（降级判定函数） |
| `cli.ts` | CLI 兜底通道 | `runCli`（统一入口，spawn `opencode <sub>`）、`runCliJson`、`parseCliJson`（整段 JSON→NDJSON 回落→显性报错）、`CliError/CliJsonParseError/CliTimeoutError`、`DEFAULT_CLI_TIMEOUT_MS=120000`（03 §3.1 禁 30-40s 误杀） |
| `endpoints/shared.ts` | 域封装共用守卫 | `asArray/asNamedRecordList/asIdentifiedList/encodePathSegment/EndpointShapeError`（形状漂移 fail-loud） |
| `endpoints/session.ts` | 会话域（清单 §1） | `listSessions/getSession/createSession(parentID 续接)/promptSession/forkSession/compactSession/interruptSession` |
| `endpoints/credential.ts` | 凭证域 | `listCredentials/activateCredential`（switch；脱敏由 redact 层统一出口） |
| `endpoints/mcp.ts` | MCP 域 | `listMcpServers`（数组/字典双形态归一化）、`connectMcpServer/disconnectMcpServer`（experimental 标注） |
| `endpoints/plugin.ts` | 插件域 | `listPlugins/checkPluginUpdates/updatePlugins`（update 后 bin 校验由 pitfalls 坑#2 承接） |
| `endpoints/asset.ts` | 资产域（只读） | `listAgents/getAgent/agentExists`（P0-1 延期项：标签 agent 引用校验挂点）、`listCommands/listSkills/getSkillFile`（experimental 标注）；**rules 无只读 API——TODO(D4) 文件系统扫描，刻意不提供假封装** |
| `endpoints/config.ts` | 配置域 | `readConfig`、`writeConfigFiveStep`（读→改→校验→写(.bak.<ts> 快照)→reload+读回验证，任一步失败 `ConfigWriteError` 携带 step/备份路径/回滚提示）、`deepMergeConfig/collectLeafPaths/getValueAtPath` |
| `endpoints/service.ts` | 服务域 | `getServiceInfo/extractServiceVersion/listProjects/patchProject` |
| `endpoints/experimental.ts` | 占位域（标注不稳） | automation×5 / machine×1 / worktree×4，全部返回 `ExperimentalResult{experimental:true, endpoint, data, note}` |
| `health.ts` | 真跑探活 | `probeServe`（GET /api/info HTTP 实测 + `versionAtLeast` 版本比对；serveUnavailable=降级判定挂点）、`probeMcpTool`（实调一次目标 MCP 工具，invoker 必注入，拒绝 list 冒充实跑）、`McpProbeCache`（10 分钟 TTL，负缓存+invalidate）、`parseVersion/compareVersions` |
| `pitfalls.ts` | 已知坑防御集中地（4 条全部实现为可复用校验函数） | 坑#1 `resolveMcpHealth`（list-only 结论 reliable=false）· 坑#2 `verifyOpencodeBin/assertOpencodeBinIntact`（which+--version 符号链接校验）· 坑#3 `analyzeHeadlessPermissionReject/assertEventBackedConclusion`（结论必须事件流支撑，退出码仅辅助）· 坑#4 `assertFiveStepComplete`（五步完成度，缺步即抛并引用铁律#69/#77） |

### src/runner/（3 文件）

| 文件 | 职责 | 关键导出 |
|------|------|----------|
| `acp-spawn.ts` | 官方 ACP spawn 计划组装（thinShell：返回计划给宿主执行，不代跑进程） | `buildAcpSpawnPlan(resolved, taskText, options)` → `{runtime:"acp", agentId, cwd, label, runTimeoutSeconds, taskText, resumeSessionId?}`（形状严格对齐任务书；model/confirm/env 不进计划，注释注明消费方）、`SpawnPlanError`（空任务书/空 cwd/非法 timeout fail-loud） |
| `headless.ts` | headless 兜底 | `runHeadless`（`opencode run -p <task> --format json`，超时 SIGTERM→宽限→SIGKILL 两段终止）、`buildHeadlessArgs`、`parseHeadlessEventStream/parseHeadlessEventLine`（progress/result/error/permission 逐行解析，噪音行显性收集）、`classifyHeadlessEventKind`、outcome 推导（timedOut→timeout > result 事件 > error 事件 > unknown；退出码 0 也不判成功） |
| `retry.ts` | 派单防御原语 | `fingerprintTaskText`（sha256 前 16 hex + 空白折叠归一化）、`OverlapGuard`（running 中同 tag+指纹拒绝并提示，`RunningIndex` 接口可替换）、`RetryTracker`（重试计数/额度/退避，unknown 终态不自动重试）、`shouldRetryOutcome` |

### core/types.ts（本批次唯一改动）

新增 `ChildProcessLike/SpawnImpl/SpawnOptionsLike` 共享类型（opencode/cli.ts 与 runner/headless.ts 共用的可注入 spawn 面，防两处漂移）。

## 3. 端点覆盖度（36/166 路径，P0-P2 子集按任务书口径）

| 域 | 已封装端点路径 | 数量 |
|----|----------------|------|
| 会话 | GET /api/session · GET /api/session/{id} · POST /api/session · POST …/prompt · …/fork · …/compact · …/interrupt | 7 |
| 凭证 | GET /api/credential · POST /api/credential/{id}/activate | 2 |
| MCP | GET /api/mcp · PUT /api/experimental/mcp/{server} · DELETE 同路径 | 3 |
| 插件 | GET /api/plugin · POST /api/plugin/check · POST /api/plugin/update | 3 |
| 资产（只读） | GET /api/agent · GET /api/agent/{id} · GET /api/command · GET /api/skill · GET /api/experimental/skill/{id}/file/{path} | 5 |
| 配置 | GET /api/config · PATCH /api/experimental/config · POST /api/location/reload | 3 |
| 服务 | GET /api/info · GET /api/project · PATCH /api/project/{id} | 3 |
| experimental 占位 | automation GET/POST/run/pause/resume · machine GET · worktree GET/POST/refresh/DELETE | 10 |

- 覆盖率 36/166 ≈ **21.7%**——按任务书「先覆盖 P0-P2 需要的端点」执行，其余域由 D4/D5/P2+ 批次按需补齐（revert/move/inbox/export/import/permission reply/fs/vcs/pty/oauth/usage 等），不预铺鸡肋封装。
- permission reply 端点的**程序化应答语义**已落在 pitfalls 坑#3 的 advice 中（`POST /api/session/{id}/permission/{req}/reply`），封装本体随 D5 批次。

## 4. 用例分布（本批次新增 165，P0 累计 287 ≥ 目标 80）

| 测试文件 | 用例数 | 覆盖重点 |
|----------|--------|----------|
| tests/opencode/client.test.ts | 21 | Basic Auth 头/URL 归一化/JSON body、401-5xx-404-非 JSON 显性分类、网络/超时→ServeUnavailable、凭证三级链（显式/env/service.json/全空报错/明文拒绝） |
| tests/opencode/cli.test.ts | 16 | spawn 参数/cwd/env 透传、整段 JSON→NDJSON 回落、非零退出与超时显性、SIGTERM→SIGKILL kill 序列、ENOENT |
| tests/opencode/endpoints/session.test.ts | 9 | 七函数路径契约、包裹形态归一化、缺 id 形状报错、路径段编码 |
| tests/opencode/endpoints/domains.test.ts | 18 | credential/mcp/plugin/asset 四域路径契约、字典/数组双形态、experimental 标注、name 候选链 |
| tests/opencode/endpoints/config.test.ts | 14 | deepMerge/叶子路径/深取纯函数、五步 happy path（调用序列+tmp 备份内容断言）、validator 通过/失败、PATCH/reload/readBack 三类失败定位、无备份拒绝、空 patch 拒绝 |
| tests/opencode/endpoints/service.test.ts | 11 | info/project 路径、版本提取四形态、experimental 十函数路径与标注、破坏性 note |
| tests/opencode/health.test.ts | 16 | 版本比较纯函数、probeServe 五态（健康/无版本/版本比对/网络/401）、TTL 缓存（过期/单清/全清）、probeMcpTool（live/cache/负缓存/缺 invoker 拒绝） |
| tests/opencode/pitfalls.test.ts | 18 | 坑#1 list-only 不可靠结论、坑#2 which+version 校验与断言异常、坑#3 权限 reject 识别+事件流结论强制、坑#4 五步缺步枚举 |
| tests/runner/acp-spawn.test.ts | 10 | 计划形状逐键断言（含 resumeSessionId 缺席）、timeout 换算与下限、agent null、fail-loud 四类 |
| tests/runner/headless.test.ts | 17 | --format json 拼装（无 --json）、4 个 fixture 解析、mock spawn 全生命周期（两段击杀/退出码 0 不判成功/事件流优先于退出码/env 透传/stderr 捕获） |
| tests/runner/retry.test.ts | 15 | 指纹确定性/归一化等价、重叠防御四象限+释放、RunningIndex 可替换、重试额度/退避/清零/非法策略 |

- 全部离线：client/endpoints/health 用注入 mock fetch；cli/headless 用注入 mock spawn（tests/helpers/fake-child.ts 伪造子进程，播放时序 data→close 与真实一致）；config 备份用 `fs.mkdtempSync` 临时目录；无任何真实 serve :4096 / 真实 opencode / 真实网络访问。
- fixture：tests/runner/fixtures/headless/*.ndjson ×4（progress-result / error / permission-reject / malformed 噪音行）。

## 5. 硬约束核对

| 约束 | 结果 |
|------|------|
| opencode/ 层之外禁止 import opencode/ | ✅ grep 审计：runner/ 仅 import core/types + node 内建；config//core/ 零 opencode 引用；方向性（runner→opencode 反向）也无 |
| 单测一律离线（mock fetch/spawn，不访问真实 serve） | ✅ 全部 fetch/spawn 注入；verifyOpencodeBin 默认 execFile 仅运行路径可用，测试全注入 fake |
| ESM/strict 零错误 | ✅ tsc NodeNext+strict+noUncheckedIndexedAccess 零错误；dist 产物 import 冒烟通过 |
| 小步提交 `<域>: <说明>` | ✅ 9 个提交（见 §7） |

## 6. 关键实现决策

1. **凭证三级链落位 client.ts**（03 §5.1）：显式注入 > `env:VAR` > `~/.config/opencode/service.json`（password/auth/server/serve 嵌套形态容错提取）> AuthResolutionError 显性报错；`opencode.auth` 无 `env:` 前缀（明文语义）直接拒绝，呼应「凭证不落配置」。解析失败即清缓存，env 修复后可重试。
2. **非 JSON 2xx 一律报错**：把「GET /session 返回 SPA HTML 假阳性」教训（03 §3.1）编码进客户端——2xx 但 body 非 JSON → ServeResponseError。SSE 流（/api/event）不适用本封装，不在 P0-2 范围。
3. **五步写流程的错误粒度**：03 §3.2 第 5 步「reload+读回验证」拆为 reload/readBack 两粒度便于定位；backupDir 为强制参数（写前 .bak.<ts> 快照硬约束，01 §2.7），快照内容=写入前配置；PATCH 请求体=补丁对象（PATCH 语义按部分更新），读回验证逐叶子路径比对——无论服务端如何解释 patch，偏差都在读回步暴露。
4. **MCP 探活的诚实设计**：`probeMcpTool` 强制注入 invoker（实调通道），缺注入即抛——拒绝以 GET /api/mcp 的 list 状态冒充实跑结论（坑#1）。真实调用通道（经会话 prompt/集成端点）由 P2 oc_mcp 接线；TTL 缓存含负缓存（失败也缓存 10 分钟防故障期放大副作用），排障可 invalidate 强制实跑。
5. **退出码纪律**：headless outcome 推导 = timedOut → timeout > result 事件 > error 事件 > unknown；退出码 0 不判成功、1 不判失败（仅记录）；`assertEventBackedConclusion` 把该规则做成可复用校验（result/error 结论缺事件支撑即抛 ExitCodeEvidenceError），供 P0-3 tools 层结算前校验。
6. **重叠防御两层口径**：OverlapGuard 内存实现防同实例重叠（01 §1.1「轻量防御」）；跨代际/跨重启强一致由 P0-3 tools 层以 ledger 建卡状态复核——`RunningIndex` 接口即为此预留（测试已验证可替换）。
7. **实验性标注结构化**：experimental 域全部返回 `ExperimentalResult{experimental:true, endpoint, data, note}`（坑#8），mcp connect/disconnect 与 skill file 同口径；标注透传到工具返回值与台账 meta 由 tools 层执行。

## 7. 提交清单（小步提交，`<域>: <说明>`）

```
fffbafd core: 子进程最小结构类型（ChildProcessLike/SpawnImpl，opencode cli 与 runner headless 共用的可注入 spawn 面）
1c4b9ca opencode: serve HTTP 客户端（Basic Auth 凭证三级链/AbortController 超时/401-5xx-非JSON 显性报错/serve 不可用降级判定）
847733b opencode: CLI 兜底通道（统一 runCli 入口/120s 禁误杀/整段 JSON 回落 NDJSON 解析/超时与非零退出显性报错）
ea77a54 opencode: endpoints 八域薄封装（session/credential/mcp/plugin/asset/config 五步写/service/experimental 占位，fail-loud 形状守卫+experimental 结构化标注）
bbef244 opencode: health 真跑探活（serve HTTP 实测 /api/info+版本比对/MCP 实调一次工具+10 分钟 TTL 缓存供 oc_status probe 档复用）
b1e6389 opencode: pitfalls 已知坑防御集中地（mcp list 假阴性/npm 同名 bin 符号链接校验/headless 事件流结论非退出码/config 五步流程强制）
46dd737 runner: acp-spawn 计划组装 + headless 兜底 + retry 防御（thinShell 计划对象/--format json 事件流解析超时终止/同 tag+指纹重叠拒绝与重试计数）
e65de14 opencode: 修复 experimental 端点标签误作 URL 路径 + config 读回缺失路径返回 undefined（语义收敛）
12cb93c tests: opencode/runner 离线单测 165 例（mock fetch/spawn 全离线：三级链/错误分类/八域路径契约/五步写含 tmp 备份/探活 TTL 缓存/坑防御/计划组装/fixture 事件流/两段击杀/重叠防御）
```

## 8. 验证记录

```
npm run build   → tsc -p tsconfig.json 零错误（ESM + NodeNext + strict + noUncheckedIndexedAccess）
npm test        → vitest run：Test Files 19 passed (19) · Tests 287 passed (287)（P0-1 122 + P0-2 165）· 全离线
dist 冒烟        → dist 产物 ESM 链路：buildAcpSpawnPlan（tag-resolver 产物→计划对象）→ parseHeadlessEventStream
                  → OverlapGuard.admit（首派放行/同指纹拒绝）→ 全模块 import 无误
依赖规则审计     → grep 审计：src/ 中 opencode/ 层之外零 "import …/opencode"；core/config 零网络模块
```

## 9. 已知限制（后续批次承接）

1. **MCP 实调通道未接线**：`probeMcpTool` 的 invoker 是注入点，真实调用通道（经会话 prompt/集成端点）由 P2 oc_mcp 批次实现——已 fail-loud 拒绝无 invoker 调用，不存在假探活。
2. **部分端点路径为清单口径推断**（credential activate、worktree refresh、prompt body 形态等），需部署后 smoke 对真实 serve 校准——各文件头已注明「以 2026-12-25 实拉 OpenAPI 为准」。
3. **响应形状为归一化守卫而非字段级类型化**：OpenAPI 字段详单实拉后方可收紧类型；当前形状漂移 fail-loud（EndpointShapeError），不静默。
4. **rules 盘点与资产写**：无 API 边界内刻意未实现——TODO(D4) 文件系统扫描 + dry-run/apply/比对流程。
5. **headless 事件分类口径**：type 直判 + error/permission 字段兜底的容错推断，需真实 headless 事件流样本校准（fixture 已覆盖 4 类形态，含噪音行）。
6. **OverlapGuard 为单实例内存实现**：跨代际/跨重启防重由 P0-3 tools 层接 ledger（RunningIndex 预留面已测试）。
7. **CLI 兜底的降级编排**：HTTP→CLI 降级的判定与执行编排（何时切 runCli）归 P0-3 tools 层——本批次提供判定函数（isServeUnavailableError/probeServe.serveUnavailable）与通道本体。
