/**
 * tools/oc-auth.ts — oc_auth 凭证管理工具（01 §2.1 D1；P1-1 任务书）。
 *
 * 三档能力：
 * - list（默认，读直通）：凭证清单（GET /api/credential），输出必须经
 *   core/redact.ts redactRecord 处理后才返回（脱敏红线：凭证字段只留尾 4 位）
 * - switch（写，需确认）：POST /api/credential/{id}/activate 切换激活凭证；
 *   serve 不可用显性报错（CLI 降级语义仅 login 享有）
 * - login / logout（写，需确认）：走 CLI（OAuth/device flow 需人工参与），
 *   插件只发起 + 提示人工完成，不代管交互步骤；login 用短窗口捕获 device flow
 *   提示输出，超窗视为「已发起、待人工」而非失败
 *
 * 依赖规则：tools/ → opencode/endpoints + opencode/cli（login/logout 降级）+ mgmt-gate。
 */

import { Type, type Static } from '@sinclair/typebox';
import { activateCredential, listCredentials } from '../opencode/endpoints/credential.js';
import { redactRecord } from '../core/redact.js';
import { mgmtConfirmParams, runMgmtWrite } from './mgmt-gate.js';
import type { OcToolDeps } from './types.js';

export const OC_AUTH_TOOL_NAME = 'oc_auth';

/** login 交互窗口毫秒：OAuth/device flow 不会在该窗口内自动完成，超窗 = 已发起待人工 */
export const LOGIN_CLI_WINDOW_MS = 15_000;

export const ocAuthParameters = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal('list'), Type.Literal('switch'), Type.Literal('login'), Type.Literal('logout')], {
      description:
        'list = 凭证清单（默认值，读直通，脱敏出口）；switch = 切换激活凭证（写，需确认）；' +
        'login/logout = 走 CLI 发起并提示人工（写，需确认，插件不代管 OAuth 交互）',
    }),
  ),
  credentialId: Type.Optional(
    Type.String({ description: 'switch：目标凭证 id（来自 list 输出）' }),
  ),
  ...mgmtConfirmParams,
});

export type OcAuthParams = Static<typeof ocAuthParameters>;

function tail(text: string, max = 400): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

// ---------------------------------------------------------------------------
// 读档：凭证清单（脱敏出口）
// ---------------------------------------------------------------------------

export interface OcAuthListResult {
  action: 'list';
  count: number;
  /** 已脱敏（redactRecord 出口：凭证类字段只留尾 4 位） */
  credentials: unknown;
  note: string;
}

export async function listAuthTier(deps: OcToolDeps, config: unknown): Promise<OcAuthListResult> {
  const rt = deps.runtime(config);
  const client = rt.mgmt.clientFactory();
  const raw = await listCredentials(client);
  return {
    action: 'list',
    count: raw.length,
    credentials: redactRecord(raw),
    note: '凭证清单已经 core/redact.ts redactRecord 脱敏（凭证类字段只留尾 4 位；路径折叠 ~）',
  };
}

// ---------------------------------------------------------------------------
// 写档：switch / login / logout（confirm 闸门）
// ---------------------------------------------------------------------------

export interface OcAuthWriteResult {
  action: 'switch' | 'login' | 'logout';
  confirmed?: true;
  cardId?: string;
  pendingConfirm?: { action: string; affects: string[]; confirmToken: string };
  notes?: string[];
  [key: string]: unknown;
}

export async function switchCredential(
  deps: OcToolDeps,
  config: unknown,
  params: OcAuthParams,
): Promise<OcAuthWriteResult | { error: string }> {
  const rt = deps.runtime(config);
  const credentialId = typeof params.credentialId === 'string' ? params.credentialId.trim() : '';
  if (credentialId === '') {
    return { error: 'switch 需要 credentialId 参数（目标凭证 id，来自 list 输出）' };
  }
  const client = rt.mgmt.clientFactory();

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'auth',
      action: `切换激活凭证 → ${credentialId}（POST /api/credential/{id}/activate）`,
      affects: [`凭证 ${credentialId} 将成为激活凭证（后续请求走该 provider 凭证）`],
      destructive: false,
      digest: { credentialId },
      execute: async () => {
        await activateCredential(client, credentialId);
        return {
          switchedTo: credentialId,
          note: '激活凭证已切换（serve HTTP 主通道）；生效情况可用 oc_auth list 复核',
        };
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, 'switch', [
    '切换执行走 serve HTTP（POST /api/credential/{id}/activate）；serve 不可用将显性报错（无 CLI 降级语义）',
  ]);
}

/** CLI 发起 login/logout（写操作：先过 confirm 闸门，执行体 = runCli 发起） */
export async function cliAuthFlow(
  deps: OcToolDeps,
  config: unknown,
  params: OcAuthParams,
  flow: 'login' | 'logout',
): Promise<OcAuthWriteResult | { error: string }> {
  const rt = deps.runtime(config);

  const gate = await runMgmtWrite(
    rt,
    {
      domain: 'auth',
      action:
        flow === 'login'
          ? '发起 opencode auth login（OAuth/device flow 需人工完成）'
          : '发起 opencode auth logout（清除本机 CLI 凭证）',
      affects:
        flow === 'login'
          ? ['opencode CLI 凭证状态（登录成功后新增/刷新 provider 凭证）']
          : ['opencode CLI 本机凭证（logout 后需重新 auth login）'],
      destructive: false,
      digest: { flow },
      execute: async () => {
        if (flow === 'login') {
          // 短窗口发起：OAuth/device flow 必然超窗，捕获提示输出后按「已发起待人工」返回
          const result = await rt.mgmt.runCli(['auth', 'login'], { timeoutMs: LOGIN_CLI_WINDOW_MS });
          if (result.timedOut) {
            return {
              initiated: true,
              interactive: true,
              stdoutPreview: result.stdout.trim() === '' ? null : tail(result.stdout),
              manualSteps: [
                '登录流程需人工参与（OAuth/device flow），插件只发起不代管',
                '请在终端执行 opencode auth login 并按提示完成授权',
              ],
              note: `CLI 已发起（${LOGIN_CLI_WINDOW_MS}ms 交互窗口后回收进程）；超窗属预期，不代表失败`,
            };
          }
          if (result.code !== 0) {
            return { error: `opencode auth login 非零退出（code=${result.code}）：${tail(result.stderr) || tail(result.stdout)}` };
          }
          return { initiated: true, interactive: false, stdoutPreview: tail(result.stdout) || null, note: 'auth login 已退出（exit 0）' };
        }
        const result = await rt.mgmt.runCli(['auth', 'logout']);
        if (result.timedOut) {
          return { error: `opencode auth logout 超时被终止（输出不完整，不可作成功结论）：${tail(result.stderr)}` };
        }
        if (result.code !== 0) {
          return { error: `opencode auth logout 非零退出（code=${result.code}）：${tail(result.stderr)}` };
        }
        return { initiated: true, interactive: false, stdoutPreview: tail(result.stdout) || null, note: 'auth logout 已执行（exit 0）' };
      },
    },
    params.confirm,
    params.confirmToken,
  );
  return mapGate(gate, flow, [
    'auth login/logout 走 CLI 兜底通道（OAuth/device flow 需人工参与，01 §2.1）',
  ]);
}

/** gate 结果 → 工具返回形状映射（pending / confirmed / error 三态） */
function mapGate(
  gate: Awaited<ReturnType<typeof runMgmtWrite>>,
  action: 'switch' | 'login' | 'logout',
  extraNotes: string[],
): OcAuthWriteResult | { error: string } {
  if ('error' in gate) return { error: gate.error };
  if (!gate.confirmed) {
    return {
      action,
      cardId: gate.cardId,
      pendingConfirm: gate.pendingConfirm,
      notes: ['写操作已挂起（pending-confirm）：带 confirm:"auto" + 同 confirmToken 二次调用才执行', ...extraNotes],
    };
  }
  return { action, confirmed: true as const, cardId: gate.cardId, ...gate.result };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function ocAuthExecute(
  deps: OcToolDeps,
  params: OcAuthParams,
  config: unknown,
): Promise<OcAuthListResult | OcAuthWriteResult | { error: string }> {
  const action = params.action ?? 'list';
  try {
    if (action === 'switch') return await switchCredential(deps, config, params);
    if (action === 'login') return await cliAuthFlow(deps, config, params, 'login');
    if (action === 'logout') return await cliAuthFlow(deps, config, params, 'logout');
    return await listAuthTier(deps, config);
  } catch (err) {
    return { error: `oc_auth ${action} 失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ocAuthExecutor(deps: OcToolDeps) {
  return (params: OcAuthParams, config: unknown) => ocAuthExecute(deps, params, config);
}
