import { describe, expect, it } from 'vitest';
import { ConfirmGate, type ConfirmDecision } from '../../src/core/confirm-gate.js';

const gate = new ConfirmGate(() => 1_700_000_000_000);

describe('core/confirm-gate — 确认档闸门（01 §1.1 / 03 §6.1）', () => {
  it('confirm=auto 直通放行', () => {
    const decision: ConfirmDecision = gate.evaluate({ tag: 'wb-dev', confirm: 'auto' });
    expect(decision.action).toBe('allow');
    expect(decision.request).toBeUndefined();
  });

  it('confirm=required 返回 pending-confirm 状态对象（同步返回、不阻塞）', () => {
    const decision = gate.evaluate({ tag: 'prod-ops', confirm: 'required' });
    expect(decision.action).toBe('pending-confirm');
    expect(decision.request).toEqual({
      status: 'pending-confirm',
      tag: 'prod-ops',
      reason: 'tag-policy',
      message: expect.stringContaining('required'),
      requestedAt: 1_700_000_000_000,
    });
  });

  it('破坏性操作强制人工批准（第 3 层闸门：confirm=auto 亦拦截）', () => {
    const decision = gate.evaluate({ tag: 'wb-dev', confirm: 'auto', destructive: true });
    expect(decision.action).toBe('pending-confirm');
    expect(decision.request?.reason).toBe('destructive');
  });

  it('destructivePolicy 可配为 auto（破坏性不再强制）', () => {
    const decision = gate.evaluate({
      tag: 'wb-dev',
      confirm: 'auto',
      destructive: true,
      destructivePolicy: 'auto',
    });
    expect(decision.action).toBe('allow');
  });

  it('confirm=required 且破坏性 → destructive 理由优先（第 3 层先判）', () => {
    const decision = gate.evaluate({ tag: 'prod-ops', confirm: 'required', destructive: true });
    expect(decision.request?.reason).toBe('destructive');
  });

  it('pending 对象的 status 与 TaskStatus.pending-confirm 对齐（供上层直接建卡）', () => {
    const decision = gate.evaluate({ tag: 'audit', confirm: 'required' });
    expect(decision.request?.status).toBe('pending-confirm');
    expect(decision.request?.tag).toBe('audit');
  });
});
