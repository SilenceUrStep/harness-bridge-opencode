/**
 * opencode/pitfalls.ts — 已知坑防御集中地（03 §3.4 表；P0-2 批次落地 4 条）。
 *
 * 每条实现为可复用校验函数，tools 层直接调用；后续坑（宿主返回值包装/SQLite WAL
 * checkpoint 等）在对应批次归口到这里，防散落各处漂移。
 *
 * #1 mcp list 假阴性      → resolveMcpHealth：健康结论以实跑一次工具调用为准
 * #2 npm 同名 bin 卸载连带 → verifyOpencodeBin / assertOpencodeBinIntact：
 *                            plugin 操作后 which opencode + --version 校验
 * #3 headless 权限默认 reject → analyzeHeadlessPermissionReject / assertEventBackedConclusion：
 *                            以事件流解析为结论，退出码仅辅助
 * #4 config 裸改          → assertFiveStepComplete：五步写流程强制（endpoints/config.ts 实现）
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { versionAtLeast } from './health.js';

// ---------------------------------------------------------------------------
// 坑 #1：mcp list 假阴性（12-20 实锤）
// ---------------------------------------------------------------------------

export type McpHealthBasis = 'real-run' | 'list-only' | 'none';

export interface McpHealthConclusion {
  /** null = 不可判定（list 状态不进结论） */
  healthy: boolean | null;
  /** reliable=false 的结论不得作为健康上报/告警依据 */
  reliable: boolean;
  basis: McpHealthBasis;
  reason: string;
}

export interface McpHealthProbeView {
  healthy: boolean;
  source: 'live' | 'cache';
  error: string | null;
  checkedAt: number;
}

/**
 * MCP 健康结论的唯一合法出口：
 * - 有实跑探活（live 或 TTL 内 cache——cache 亦是实跑的产物）→ reliable 结论
 * - 只有 GET /api/mcp 的 list 状态 → reliable=false（坑 #1 假阴性，不作结论）
 */
export function resolveMcpHealth(input: { probe?: McpHealthProbeView | null; listStatus?: string | null }): McpHealthConclusion {
  const { probe, listStatus } = input;
  if (probe !== undefined && probe !== null) {
    return {
      healthy: probe.healthy,
      reliable: true,
      basis: 'real-run',
      reason: probe.healthy
        ? `实调工具成功（source=${probe.source}，checkedAt=${probe.checkedAt}）——健康结论以实跑为准`
        : `实调工具失败：${probe.error ?? '(无错误详情)'}——健康结论以实跑为准`,
    };
  }
  if (typeof listStatus === 'string' && listStatus !== '') {
    return {
      healthy: null,
      reliable: false,
      basis: 'list-only',
      reason: `mcp list 状态「${listStatus}」不作健康结论（坑防御 #1：list 正常≠工具可调，12-20 假阴性实锤）——以 probeMcpTool 实调为准`,
    };
  }
  return {
    healthy: null,
    reliable: false,
    basis: 'none',
    reason: '未提供实跑探活或 list 状态——无可判定依据',
  };
}

// ---------------------------------------------------------------------------
// 坑 #2：npm 同名 bin 卸载连带符号链接（12-24 实锤）
// ---------------------------------------------------------------------------

export interface BinVerifyResult {
  ok: boolean;
  /** which 解析到的 bin 绝对路径（未找到为 null） */
  binPath: string | null;
  /** `opencode --version` 输出（校验失败为 null） */
  version: string | null;
  error: string | null;
  checks: { which: boolean; version: boolean };
}

export type BinExecutor = (
  command: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;

const execFileAsync = promisify(execFile);

/** 默认执行器：真实 which/--version（真实网络外路径，仅 plugin 操作后校验时调用） */
const defaultBinExecutor: BinExecutor = async (command, args) => {
  try {
    const result = await execFileAsync(command, [...args], { timeout: 15_000 });
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: 0 };
  } catch (err) {
    const error = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? error.message ?? '',
      exitCode: typeof error.code === 'number' ? error.code : null,
    };
  }
};

export interface VerifyOpencodeBinOptions {
  exec?: BinExecutor;
  bin?: string;
  /** 期望最低版本（可选，坑 #2 附带版本校验） */
  expectedVersion?: string;
}

/**
 * opencode CLI bin 完整性校验（plugin update/remove 后必须跑，01 §2.3）：
 * ① `which <bin>` 解析符号链接（npm 同名包卸载会连带删链接）→ ② `<bin> --version` 实跑。
 */
export async function verifyOpencodeBin(options: VerifyOpencodeBinOptions = {}): Promise<BinVerifyResult> {
  const exec = options.exec ?? defaultBinExecutor;
  const bin = options.bin ?? 'opencode';

  const which = await exec('which', [bin]);
  const binPath = which.exitCode === 0 ? which.stdout.trim() : null;
  if (binPath === null || binPath === '') {
    return {
      ok: false,
      binPath: null,
      version: null,
      error: `which ${bin} 未解析到可执行文件（npm 同名 bin 卸载可能连带符号链接，坑防御 #2）`,
      checks: { which: false, version: false },
    };
  }

  const versionRun = await exec(binPath, ['--version']);
  const version = versionRun.exitCode === 0 ? versionRun.stdout.trim() : null;
  if (version === null || version === '') {
    return {
      ok: false,
      binPath,
      version: null,
      error: `${binPath} --version 失败（exit=${versionRun.exitCode}，stderr: ${versionRun.stderr.slice(0, 200)}）——bin 链接存在但不可执行，疑似被同名包连带破坏（坑防御 #2）`,
      checks: { which: true, version: false },
    };
  }

  if (options.expectedVersion !== undefined) {
    const match = versionAtLeast(version, options.expectedVersion);
    if (match !== true) {
      return {
        ok: false,
        binPath,
        version,
        error: `bin 版本 ${version} 低于/不可比期望 ${options.expectedVersion}（坑防御 #2 附带版本校验）`,
        checks: { which: true, version: false },
      };
    }
  }

  return { ok: true, binPath, version, error: null, checks: { which: true, version: true } };
}

export class OpencodeBinDamagedError extends Error {
  readonly result: BinVerifyResult;

  constructor(message: string, result: BinVerifyResult) {
    super(message);
    this.name = 'OpencodeBinDamagedError';
    this.result = result;
  }
}

/** 校验函数：bin 校验不通过即抛（plugin 操作后调用点一行接入） */
export function assertOpencodeBinIntact(result: BinVerifyResult): void {
  if (!result.ok) {
    throw new OpencodeBinDamagedError(`opencode CLI bin 校验失败（坑防御 #2）：${result.error}`, result);
  }
}

// ---------------------------------------------------------------------------
// 坑 #3：headless 权限默认 reject —— 以事件流解析为结论，退出码仅辅助
// ---------------------------------------------------------------------------

export interface HeadlessPermissionFinding {
  /** 疑似权限默认 reject（静默失败/卡死的典型根因） */
  suspect: boolean;
  evidence: string[];
  advice: string;
}

/**
 * 扫描 headless 事件流，识别权限默认 reject 的痕迹（01 §2.5 / 03 §2.3）。
 * 事件形状按 runner/headless.ts 的 JSON 事件流口径（kind/type + message/text）；
 * 此处以结构化只读方式消费，不反向依赖 runner 层。
 */
export function analyzeHeadlessPermissionReject(
  events: readonly unknown[],
  input: { stderr?: string | null } = {},
): HeadlessPermissionFinding {
  const evidence: string[] = [];
  events.forEach((event, index) => {
    if (event === null || typeof event !== 'object') return;
    const record = event as Record<string, unknown>;
    const kind = typeof record['kind'] === 'string' ? record['kind'] : '';
    const type = typeof record['type'] === 'string' ? record['type'] : '';
    if (kind === 'permission' || type.startsWith('permission')) {
      evidence.push(`events[${index}]: ${preview(record)}`);
      return;
    }
    const message = typeof record['message'] === 'string' ? record['message'] : typeof record['text'] === 'string' ? record['text'] : '';
    if ((kind === 'error' || type === 'error') && /permission|权限/i.test(message)) {
      evidence.push(`events[${index}] error 提及权限: ${message.slice(0, 200)}`);
    }
  });
  if (typeof input.stderr === 'string' && /permission denied|权限/i.test(input.stderr)) {
    evidence.push(`stderr 提及权限: ${input.stderr.slice(0, 200)}`);
  }
  return {
    suspect: evidence.length > 0,
    evidence,
    advice:
      'headless 权限请求默认 reject（坑防御 #3）：派单改走 permission reply API 程序化应答（POST /api/session/{id}/permission/{req}/reply），或该标签 confirm=required 转人工批准',
  };
}

export type HeadlessStreamConclusion = 'result' | 'error' | 'timeout' | 'unknown';

export class ExitCodeEvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExitCodeEvidenceError';
  }
}

/**
 * 结论必须由事件流支撑，退出码不可作唯一证据（坑防御 #3 核心规则，03 §2.3
 * 「退出码仅 0/1 不可信，必须解析事件流」）：
 * - conclusion=result 必须有 result 事件；conclusion=error 必须有 error 事件
 * - timeout 结论天然成立（我们亲手终止的进程退出码更不可信）
 * - 违反即抛 ExitCodeEvidenceError（fail-loud，防退出码误判静默扩散）
 */
export function assertEventBackedConclusion(input: {
  conclusion: HeadlessStreamConclusion;
  hasResultEvent: boolean;
  hasErrorEvent: boolean;
  timedOut: boolean;
  exitCode?: number | null;
}): void {
  const { conclusion, hasResultEvent, hasErrorEvent, timedOut } = input;
  if (conclusion === 'result' && !hasResultEvent) {
    throw new ExitCodeEvidenceError(
      `结论 result 缺少 result 事件支撑（exitCode=${input.exitCode ?? 'null'}）——退出码不可作成功证据（坑防御 #3）`,
    );
  }
  if (conclusion === 'error' && !hasErrorEvent) {
    throw new ExitCodeEvidenceError(
      `结论 error 缺少 error 事件支撑（exitCode=${input.exitCode ?? 'null'}）——退出码不可作失败证据（坑防御 #3）`,
    );
  }
  if (conclusion === 'timeout' && !timedOut) {
    throw new ExitCodeEvidenceError('结论 timeout 但 timedOut=false——超时结论只能由超时终止方给出');
  }
}

// ---------------------------------------------------------------------------
// 坑 #4：config 裸改 —— 五步写流程强制
// ---------------------------------------------------------------------------

/** 五步粒度（03 §3.2 第 5 步「reload+读回验证」拆 reload/readBack 两粒度便于定位） */
export const FIVE_STEP_NAMES = ['read', 'mutate', 'validate', 'write', 'reload', 'readBack'] as const;
export type FiveStepName = (typeof FIVE_STEP_NAMES)[number];

export class ConfigRawWriteError extends Error {
  readonly missing: readonly FiveStepName[];

  constructor(message: string, missing: readonly FiveStepName[]) {
    super(message);
    this.name = 'ConfigRawWriteError';
    this.missing = missing;
  }
}

/**
 * 五步写流程完成度校验（坑防御 #4）：任一步未标记完成即抛。
 * 使用点：tools 层在配置写结果入台账前校验（防上游谎报/漏步）；
 * 实现本体在 endpoints/config.writeConfigFiveStep（读→改→校验→写→reload+读回）。
 */
export function assertFiveStepComplete(steps: Partial<Record<FiveStepName, unknown>>): void {
  const missing = FIVE_STEP_NAMES.filter((name) => steps[name] !== true);
  if (missing.length > 0) {
    throw new ConfigRawWriteError(
      `检测到 config 裸改倾向：五步写流程缺步 [${missing.join(', ')}]` +
        '（坑防御 #4；铁律#69/#77：falsetrue 事故与 crash loop 29.5h 事故的制度化防御）——一律走 endpoints/config.writeConfigFiveStep',
      missing,
    );
  }
}

function preview(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
