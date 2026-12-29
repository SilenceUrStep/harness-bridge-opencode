import { describe, expect, it } from 'vitest';
import { normalizePath, redactRecord, redactValue } from '../../src/core/redact.js';

const HOME = '/Users/liguanhua';

describe('core/redact — redactValue 凭证掩码（03 §6.2：只留尾 4 位，前缀 ****）', () => {
  it('长值保留尾 4 位', () => {
    expect(redactValue('sk-abcdef123456')).toBe('****3456');
    expect(redactValue('P@ssw0rd!2026')).toBe('****2026');
  });

  it('≤4 位全掩码（防短值整串泄漏的边界）', () => {
    expect(redactValue('abcd')).toBe('****');
    expect(redactValue('abc')).toBe('****');
    expect(redactValue('a')).toBe('****');
    expect(redactValue('')).toBe('****');
  });

  it('恰好 5 位：尾 4 位保留、首字符掩码', () => {
    expect(redactValue('x9876')).toBe('****9876');
  });
});

describe('core/redact — redactRecord 凭证字段扫描', () => {
  it('凭证类键（含分隔符/大小写变体）脱敏', () => {
    const out = redactRecord({
      password: 'correct-horse-battery',
      TOKEN: 'tok-1234567890',
      apiKey: 'ak-abcdef9999',
      'client-secret': 'cs-7777777777',
      accessKey: 'ak-1234567890',
      PRIVATE_KEY: 'pk-abcdefghij',
      auth: 'env:OPENCODE_SERVER_PASSWORD',
    }) as Record<string, string>;
    expect(out.password).toBe('****tery');
    expect(out.TOKEN).toBe('****7890');
    expect(out.apiKey).toBe('****9999');
    expect(out['client-secret']).toBe('****7777');
    expect(out.accessKey).toBe('****7890');
    expect(out.PRIVATE_KEY).toBe('****ghij');
    expect(out.auth).toBe('****WORD');
  });

  it('非凭证键保持原值', () => {
    const out = redactRecord({ name: 'alice', status: 'ok', tag: 'wb-dev' }) as Record<string, string>;
    expect(out).toEqual({ name: 'alice', status: 'ok', tag: 'wb-dev' });
  });

  it('嵌套对象与数组递归', () => {
    const out = redactRecord({
      opencode: { auth: 'user:supersecret9999' },
      history: [{ password: 'hunter2hunter2' }, { note: 'plain' }],
    }) as {
      opencode: { auth: string };
      history: Array<{ password?: string; note?: string }>;
    };
    expect(out.opencode.auth).toBe('****9999');
    expect(out.history[0]?.password).toBe('****ter2');
    expect(out.history[1]?.note).toBe('plain');
  });

  it('数值/布尔穿过凭证键不误伤（如 costTokens）', () => {
    const out = redactRecord({ costTokens: 1234, retryCount: 2, enabled: true }) as Record<string, unknown>;
    expect(out.costTokens).toBe(1234);
    expect(out.retryCount).toBe(2);
    expect(out.enabled).toBe(true);
  });

  it('extraCredentialKeys 扩展匹配', () => {
    const out = redactRecord({ hbSpecial: 'topsecret4242' }, { extraCredentialKeys: ['hbSpecial'] }) as Record<string, string>;
    expect(out.hbSpecial).toBe('****4242');
  });

  it('返回新对象，入参不被修改', () => {
    const input = { password: 'supersecret9999', nested: { token: 'tok-xyzw1234' } };
    const snapshot = JSON.parse(JSON.stringify(input));
    const out = redactRecord(input) as typeof input;
    expect(out.password).toBe('****9999');
    expect(input).toEqual(snapshot);
  });
});

describe('core/redact — 路径归一化（home 折叠为 ~）', () => {
  it('home 下路径折叠', () => {
    expect(normalizePath(`${HOME}/work/x`, { home: HOME })).toBe('~/work/x');
    expect(normalizePath(`${HOME}`, { home: HOME })).toBe('~');
    expect(normalizePath(`${HOME}/`, { home: HOME })).toBe('~/');
  });

  it('非 home 路径与相对路径不变', () => {
    expect(normalizePath('/opt/data/ledger.db', { home: HOME })).toBe('/opt/data/ledger.db');
    expect(normalizePath('~/relative/stays', { home: HOME })).toBe('~/relative/stays');
    expect(normalizePath('/Users/liguanhua2/other', { home: HOME })).toBe('/Users/liguanhua2/other');
  });

  it('路径类键在 redactRecord 中归一化', () => {
    const out = redactRecord(
      {
        cwd: `${HOME}/knowledgebase/dev-workbench`,
        logFile: `${HOME}/jarvisLogs/a.log`,
        tagsFile: `${HOME}/hb/tags.yaml`,
        note: 'untouched',
      },
      { home: HOME },
    ) as Record<string, string>;
    expect(out.cwd).toBe('~/knowledgebase/dev-workbench');
    expect(out.logFile).toBe('~/jarvisLogs/a.log');
    expect(out.tagsFile).toBe('~/hb/tags.yaml');
    expect(out.note).toBe('untouched');
  });
});
