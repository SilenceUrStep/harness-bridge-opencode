/**
 * core/types.ts — 全局类型（纯类型与常量，零运行时依赖）。
 *
 * 口径来源：
 * - 台账三表（task / task_event / message）字段：《技术设计文档》§4.2
 * - 任务状态机与事件语义：《功能设计文档》§1.2 / 《技术设计文档》§2.2
 * - 标签语义：《功能设计文档》§1.1 / 《技术设计文档》§4.1
 *
 * core/ 不触达 opencode 与网络（本地存储 SQLite / 落盘标记除外）。
 */

// ---------------------------------------------------------------------------
// 台账枚举
// ---------------------------------------------------------------------------

/** 任务状态机（03 §4.2 task.status） */
export type TaskStatus =
  | 'running'
  | 'success'
  | 'failed'
  | 'timeout'
  | 'lost'
  | 'pending-confirm';

export const TASK_STATUSES = [
  'running',
  'success',
  'failed',
  'timeout',
  'lost',
  'pending-confirm',
] as const;

/** 终态集合：三路终态结算「先到先得」幂等的前提（03 §2.2） */
export const TERMINAL_TASK_STATUSES = ['success', 'failed', 'timeout', 'lost'] as const;

/** 任务来源（03 §4.2 task.source） */
export type TaskSource = 'acp' | 'headless' | 'exec' | 'manual' | 'mgmt';

export const TASK_SOURCES = ['acp', 'headless', 'exec', 'manual', 'mgmt'] as const;

/** 确认档（01 §1.1 / 03 §4.1） */
export type ConfirmPolicy = 'auto' | 'required';

export const CONFIRM_POLICIES = ['auto', 'required'] as const;

/** 事件流水 kind（03 §4.2 task_event.kind） */
export type TaskEventKind = 'spawned' | 'progress' | 'result' | 'alert' | 'confirm' | 'mgmt';

export const TASK_EVENT_KINDS = ['spawned', 'progress', 'result', 'alert', 'confirm', 'mgmt'] as const;

/** mailbox 消息 kind（03 §4.2 message.kind） */
export type MessageKind = 'progress' | 'result' | 'notify' | 'confirm-request';

export const MESSAGE_KINDS = ['progress', 'result', 'notify', 'confirm-request'] as const;

// ---------------------------------------------------------------------------
// 标识口径（03 §4.2）：系统内部合成任务 / 管理域写操作
// ---------------------------------------------------------------------------

export const SYSTEM_TAG = '__system__';
export const MGMT_TAG_PREFIX = 'mgmt:';

// ---------------------------------------------------------------------------
// 运行时守卫（台账写入前 fail-loud，SQLite TEXT 不会替我们约束枚举）
// ---------------------------------------------------------------------------

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isTaskSource(value: unknown): value is TaskSource {
  return typeof value === 'string' && (TASK_SOURCES as readonly string[]).includes(value);
}

export function isTaskEventKind(value: unknown): value is TaskEventKind {
  return typeof value === 'string' && (TASK_EVENT_KINDS as readonly string[]).includes(value);
}

export function isMessageKind(value: unknown): value is MessageKind {
  return typeof value === 'string' && (MESSAGE_KINDS as readonly string[]).includes(value);
}

export function isConfirmPolicy(value: unknown): value is ConfirmPolicy {
  return typeof value === 'string' && (CONFIRM_POLICIES as readonly string[]).includes(value);
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status);
}

// ---------------------------------------------------------------------------
// 台账记录
// ---------------------------------------------------------------------------

/** task 表一行（03 §4.2；DB 列为 snake_case，此处为 TS 侧 camelCase 视图） */
export interface TaskRecord {
  /** hboc_<ts>_<rand> */
  id: string;
  /** 标签名；管理写操作为 'mgmt:<domain>'；系统合成为 '__system__' */
  tag: string | null;
  /** 执行人格 */
  agent: string | null;
  cwd: string | null;
  model: string | null;
  /** 任务书摘要 */
  title: string | null;
  status: TaskStatus;
  source: TaskSource;
  /** opencode / 官方会话 id */
  sessionId: string | null;
  /** 兜底进程 pid（headless） */
  pid: number | null;
  exitCode: number | null;
  errorText: string | null;
  costTokens: number | null;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  /** JSON：参数快照 / 降级标注 / experimental 标注 */
  meta: Record<string, unknown> | null;
}

/** task_event 表一行 */
export interface TaskEvent {
  id: number;
  taskId: string;
  ts: number;
  kind: TaskEventKind;
  /** JSON payload */
  payload: Record<string, unknown> | null;
}

/** message 表一行（mailbox，pull-only，跨重启持久） */
export interface MessageRecord {
  id: number;
  /** 关联任务 / 前序消息（retryOf 链） */
  corrId: string | null;
  fromAgent: string | null;
  toAgent: string | null;
  kind: MessageKind;
  /** JSON body */
  body: Record<string, unknown>;
  createdAt: number | null;
  /** 消费标记（takeMessages 时写入） */
  consumedAt: number | null;
}

// ---------------------------------------------------------------------------
// 标签与派单参数
// ---------------------------------------------------------------------------

/**
 * 标签规格（03 §4.1）：YAML 登记表经 config/tags.ts 加载校验后的产物。
 * timeout 解析为毫秒；agent 仅记为字符串引用——存在性校验按 workspace 粒度
 * 由 opencode 层完成（core 不触网，见 03 §4.1）。
 */
export interface TagSpec {
  name: string;
  description: string | null;
  /** 显式工作目录；null = 未配（经 inheritCwd 或全局兜底） */
  cwd: string | null;
  /** inherit: global —— 显式声明继承 globalWorkspace（有意选择，非 fallback） */
  inheritCwd: boolean;
  timeoutMs: number | null;
  model: string | null;
  /** 执行人格引用；null = 通用人格（03 §4.1「可省略=null 通用人格」） */
  agent: string | null;
  confirm: ConfirmPolicy | null;
  env: Record<string, string>;
}

/** 标签查询视图（config/TagRegistry 结构性满足，core 不反向依赖 config） */
export interface TagLookup {
  get(tag: string): TagSpec | undefined;
  names(): string[];
}

/** 派单全局默认（由 config 层从 PluginConfig 映射而来） */
export interface DispatchDefaults {
  /** cwd 最终兜底目录（03 §5.1 globalWorkspace） */
  globalWorkspace: string;
  /** 全局超时默认毫秒（03 §5.1 defaultTimeoutMs） */
  defaultTimeoutMs: number;
  /** 全局确认档默认（03 §5.1 confirm.default） */
  confirmDefault: ConfirmPolicy;
}

/** oc_run 显式参数（AI 显式指定，优先级最高） */
export interface ExplicitDispatchParams {
  cwd?: string;
  timeoutMs?: number;
  model?: string;
  /** undefined = 不指定（沿用标签）；null = 显式清空（通用人格） */
  agent?: string | null;
  confirm?: ConfirmPolicy;
  /** 同键覆盖标签 env，异键保留 */
  env?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// 子进程最小结构（opencode/cli.ts 与 runner/headless.ts 共用的可注入 spawn 面）
// ---------------------------------------------------------------------------

/** spawn 选项的最小视图（真实 node:child_process spawn 选项的结构子集） */
export interface SpawnOptionsLike {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

/** 子进程最小结构：真实 ChildProcess 结构满足，测试可注入伪造实现（离线单测） */
export interface ChildProcessLike {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly killed: boolean;
  readonly exitCode: number | null;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

/** 可注入的 spawn 实现（单测离线：mock spawn，不拉起真实进程） */
export type SpawnImpl = (
  command: string,
  args: readonly string[],
  options?: SpawnOptionsLike,
) => ChildProcessLike;

/** 标签解析产物（派单计划输入） */
export interface ResolvedDispatch {
  tag: string;
  cwd: string;
  timeoutMs: number;
  model: string | null;
  agent: string | null;
  confirm: ConfirmPolicy;
  env: Record<string, string>;
  /**
   * true = cwd 未在显式参数与标签中配置，由 globalWorkspace 兜底
   * （01 §1.1 口径：结果中标注「兜底目录」）
   */
  fallbackCwd: boolean;
}
