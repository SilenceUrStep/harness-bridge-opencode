/**
 * tests/tools/oc-auth.test.ts — oc_auth 离线单测。
 * 覆盖：list 脱敏出口（redactRecord：凭证字段只留尾 4 位）、switch 写闸门（pending/token）、
 * login CLI 短窗口发起（超窗 = 已发起待人工）、logout CLI、serve 不可用显性报错（switch 无降级）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ocAuthExecute, LOGIN_CLI_WINDOW_MS } from '../../src/tools/oc-auth.js';
import { captureClient, type CapturedClient } from '../helpers/mock-client.js';
import { makeTestRuntime, type TestRuntime } from './helpers.js';
import { ServeUnavailableError } from '../../src/opencode/client.js';

let env: TestRuntime;
let captured: CapturedClient;
let cliCalls: Array<{ args: readonly string[]; timeoutMs?: number }>;

beforeEach(() => {
  captured = captureClient(() => []);
  cliCalls = [];
  env = makeTestRuntime({
    mgmtDeps: {
      clientFactory: () => captured.client,
      runCli: async (args, options) => {
        cliCalls.push({ args, timeoutMs: options?.timeoutMs });
        return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
      },
    },
  });
});
afterEach(() => {
  env.ledger.close();
});

const CREDENTIALS = [
  { id: 'cred-1', provider: 'tencenttokenplan', apiKey: 'sk-abcdef1234567890', token: 'tok-secret-9999' },
  { id: 'cred-2', provider: 'openai', apikey: 'short' },
];

describe('oc_auth 读直通（action:list）——脱敏出口', () => {
  it('凭证清单经 redactRecord 脱敏：长值留尾 4 位，短值全掩码；原始值不外泄', async () => {
    captured = captureClient(() => CREDENTIALS);
    const result = await ocAuthExecute(env.deps, {}, {});
    if (!('credentials' in result)) throw new Error('应为 list 结果');
    expect(result.count).toBe(2);
    const text = JSON.stringify(result.credentials);
    expect(text).toContain('****7890'); // apiKey 尾 4 位
    expect(text).toContain('****9999'); // token 尾 4 位
    expect(text).toContain('****'); // 短值全掩码
    expect(text).not.toContain('sk-abcdef1234567890');
    expect(text).not.toContain('tok-secret-9999');
    expect(result.note).toContain('redactRecord');
    expect(env.ledger.listTasks({}).length).toBe(0); // 读直通零台账
  });
});

describe('oc_auth 写档 switch（确认闸门；无 CLI 降级语义）', () => {
  it('首次调用 → pendingConfirm + 落 mgmt pending 卡，不发 activate 请求', async () => {
    const result = await ocAuthExecute(env.deps, { action: 'switch', credentialId: 'cred-2' }, {});
    if (!('pendingConfirm' in result) || result.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    expect(result.pendingConfirm.action).toContain('cred-2');
    expect(captured.calls.every((call) => call.method !== 'POST')).toBe(true);
    expect(env.ledger.getTask(result.cardId)?.tag).toBe('mgmt:auth');
  });

  it("confirm:'auto' 直通执行 activate；token 二次调用闭环", async () => {
    captured = captureClient((call) => {
      if (call.method === 'POST' && call.url.endsWith('/activate')) return { ok: true };
      return [];
    });
    const direct = await ocAuthExecute(env.deps, { action: 'switch', credentialId: 'cred-1', confirm: 'auto' }, {});
    if (!('confirmed' in direct) || direct.confirmed !== true) throw new Error('auto 应直通执行');
    expect(direct.switchedTo).toBe('cred-1');
    expect(captured.calls[0]?.url).toBe('http://127.0.0.1:4096/api/credential/cred-1/activate');
    expect(env.ledger.getTask(direct.cardId)?.status).toBe('success');

    const first = await ocAuthExecute(env.deps, { action: 'switch', credentialId: 'cred-1' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    const second = await ocAuthExecute(
      env.deps,
      { action: 'switch', credentialId: 'cred-1', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken },
      {},
    );
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
  });

  it('serve 不可用（网络异常）→ 执行失败显性报错（卡 failed，不静默降级）', async () => {
    captured = captureClient(() => {
      throw new TypeError('fetch failed');
    });
    const result = await ocAuthExecute(env.deps, { action: 'switch', credentialId: 'cred-1', confirm: 'auto' }, {});
    if (!('error' in result) || typeof result.error !== 'string') throw new Error('应显性报错');
    expect(result.error).toContain('执行失败');
    const failed = env.ledger.listTasks({ status: 'failed', source: 'mgmt' });
    expect(failed.length).toBe(1);
  });

  it('缺 credentialId 显性报错', async () => {
    const missing = await ocAuthExecute(env.deps, { action: 'switch' }, {});
    expect('error' in missing && missing.error).toContain('credentialId');
  });
});

describe('oc_auth CLI 流（login/logout：只发起 + 提示人工）', () => {
  it('login：短窗口发起（超窗 = 已发起待人工，附 manualSteps 与 stdout 预览）', async () => {
    env.mgmtDeps.runCli = async (args, options) => {
      cliCalls.push({ args, timeoutMs: options?.timeoutMs });
      return { code: null, signal: 'SIGTERM', stdout: 'visit https://opencode.ai/device?code=ABCD', stderr: '', timedOut: true, durationMs: LOGIN_CLI_WINDOW_MS };
    };
    const result = await ocAuthExecute(env.deps, { action: 'login', confirm: 'auto' }, {});
    if (!('confirmed' in result) || result.confirmed !== true) throw new Error('login auto 应直通执行');
    expect(result.initiated).toBe(true);
    expect(result.interactive).toBe(true);
    expect(result.stdoutPreview).toContain('device?code=');
    expect((result.manualSteps as string[]).join(' ')).toContain('opencode auth login');
    expect(cliCalls[0]?.args).toEqual(['auth', 'login']);
    expect(cliCalls[0]?.timeoutMs).toBe(LOGIN_CLI_WINDOW_MS);
    expect(env.ledger.getTask(result.cardId)?.status).toBe('success');
  });

  it('login 窗口内非零退出 → 显性报错（卡 failed）', async () => {
    env.mgmtDeps.runCli = async () => ({ code: 1, signal: null, stdout: '', stderr: 'provider unavailable', timedOut: false, durationMs: 5 });
    const result = await ocAuthExecute(env.deps, { action: 'login', confirm: 'auto' }, {});
    if (!('error' in result) || typeof result.error !== 'string') throw new Error('应显性报错');
    expect(result.error).toContain('auth login');
    expect(env.ledger.listTasks({ status: 'failed', source: 'mgmt' }).length).toBe(1);
  });

  it('logout：CLI exit 0 → 完成；非零 → 显性报错', async () => {
    const ok = await ocAuthExecute(env.deps, { action: 'logout', confirm: 'auto' }, {});
    if (!('confirmed' in ok) || ok.confirmed !== true) throw new Error('logout auto 应执行');
    expect(cliCalls[0]?.args).toEqual(['auth', 'logout']);
    expect(cliCalls[0]?.timeoutMs).toBeUndefined(); // logout 用绑定默认超时（120s 口径）
    expect(env.ledger.getTask(ok.cardId)?.status).toBe('success');

    env.mgmtDeps.runCli = async () => ({ code: 2, signal: null, stdout: '', stderr: 'not logged in', timedOut: false, durationMs: 5 });
    const bad = await ocAuthExecute(env.deps, { action: 'logout', confirm: 'auto' }, {});
    expect('error' in bad && bad.error).toContain('auth logout');
  });

  it('login 也走 confirm 闸门（写操作默认 required）', async () => {
    const first = await ocAuthExecute(env.deps, { action: 'login' }, {});
    if (!('pendingConfirm' in first) || first.pendingConfirm === undefined) throw new Error('应为 pending 结果');
    expect(cliCalls.length).toBe(0); // 未确认不发起
    const second = await ocAuthExecute(env.deps, { action: 'login', confirm: 'auto', confirmToken: first.pendingConfirm.confirmToken }, {});
    if (!('confirmed' in second) || second.confirmed !== true) throw new Error('token 应执行');
    expect(cliCalls.length).toBe(1);
  });
});

describe('oc_auth 元数据', () => {
  it('ServeUnavailableError 归类为网络异常（execute 体抛出 → settle 捕获为失败）', async () => {
    captured = captureClient(() => {
      throw new ServeUnavailableError('network', 'http://127.0.0.1:4096/api/credential', 'down');
    });
    const result = await ocAuthExecute(env.deps, { action: 'switch', credentialId: 'c', confirm: 'auto' }, {});
    expect('error' in result).toBe(true);
  });
});
