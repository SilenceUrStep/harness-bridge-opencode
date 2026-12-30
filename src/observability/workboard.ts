/**
 * observability/workboard.ts — Workboard 卡片投影（01 §3 档2；P3）。
 *
 * 派单落卡（oc_run → workboard.cards.create）+ 终态同步（settle →
 * workboard.cards.update）。经宿主 plugin-sdk 的 callGatewayTool 调
 * Gateway RPC；目标 workboard 插件需 enabled（stock 内置）。
 *
 * 防线：
 * - fail-open：投影失败只留痕日志，绝不阻断派单/结算主链路
 * - 幂等锚：ledger meta.workboardCardId 存卡片 id；创建失败不重试堆积
 * - 方法名按官方文档对称推定（cards.list/update/move/archive/delete 实证；
 *   create 若 404 由显性日志暴露，修正成本一行）
 *
 * 依赖规则：observability/ 只依赖 core/ 与本目录；宿主 SDK 经动态 import
 * 隔离（测试离线、SDK 不可用时优雅降级为 no-op）。
 */

import type { Ledger } from '../core/ledger.js';

/** 卡片状态映射（台账状态 → Workboard 列） */
function workboardStatusOf(taskStatus: string): string {
  switch (taskStatus) {
    case 'running':
      return 'running';
    case 'pending-confirm':
      return 'review';
    case 'success':
      return 'done';
    case 'failed':
      return 'blocked';
    case 'timeout':
      return 'blocked';
    case 'lost':
      return 'backlog';
    default:
      return 'todo';
  }
}

interface WorkboardCallDeps {
  ledger: Ledger;
  log: { warn: (message: string) => void; info: (message: string) => void; error: (message: string) => void };
  /** 调用通道注入（默认动态 import 宿主 SDK；测试注入假通道） */
  call?: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

async function callWorkboard(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sdk = (await import('openclaw/plugin-sdk/agent-harness-runtime')) as {
    callGatewayTool?: <T = Record<string, unknown>>(
      method: string,
      opts: { timeoutMs?: number },
      params?: unknown,
    ) => Promise<T>;
  };
  if (typeof sdk.callGatewayTool !== 'function') {
    throw new Error('plugin-sdk callGatewayTool 不可用（宿主版本不匹配）');
  }
  return sdk.callGatewayTool<Record<string, unknown>>(method, { timeoutMs: 15_000 }, params);
}

/** 卡片 id 解析：兼容顶层 id、顶层 cardId、嵌套 {card:{id}} 三种返回形状 */
function parseCardId(result: Record<string, unknown>): string | null {
  if (typeof result['id'] === 'string') return result['id'];
  if (typeof result['cardId'] === 'string') return result['cardId'];
  const card = result['card'];
  if (typeof card === 'object' && card !== null && typeof (card as Record<string, unknown>)['id'] === 'string') {
    return (card as Record<string, unknown>)['id'] as string;
  }
  return null;
}

/** 派单落卡：oc_run 落 running 卡（title 截 180 字符——卡片字段上限） */
export async function createWorkboardCard(
  deps: WorkboardCallDeps,
  task: { id: string; title: string; tag: string | null },
): Promise<{ cardId: string | null }> {
  const call = deps.call ?? callWorkboard;
  try {
    const result = await call('workboard.cards.create', {
      title: task.title.slice(0, 180) || task.id,
      status: 'running',
      priority: 'normal',
      labels: ['harness-bridge-opencode', task.tag ?? 'notag'].map((l) => l.slice(0, 40)),
      notes: `taskId: ${task.id}`,
    });
    const cardId = parseCardId(result);
    if (cardId !== null) {
      deps.ledger.updateTaskStatus(task.id, 'running', { meta: { workboardCardId: cardId } });
      deps.log.info(`Workboard 卡片已建（task=${task.id}, card=${cardId}）`);
    } else {
      deps.log.warn(`Workboard 建卡返回无 id（task=${task.id}）：${JSON.stringify(result).slice(0, 200)}`);
    }
    return { cardId };
  } catch (err) {
    deps.log.warn(`Workboard 建卡失败（fail-open 不阻断派单；task=${task.id}）：${err instanceof Error ? err.message : String(err)}`);
    return { cardId: null };
  }
}

/** 终态同步：settle 时把卡片移到 done/blocked 列 */
export async function updateWorkboardCard(
  deps: WorkboardCallDeps,
  task: { id: string; status: string; title: string },
): Promise<void> {
  const call = deps.call ?? callWorkboard;
  const rec = deps.ledger.getTask(task.id);
  const cardId = typeof rec?.meta?.['workboardCardId'] === 'string' ? (rec.meta['workboardCardId'] as string) : null;
  if (cardId === null) return; // 无卡（创建失败或未启用投影）——静默跳过
  try {
    await call('workboard.cards.update', {
      id: cardId,
      status: workboardStatusOf(task.status),
    });
    deps.log.info(`Workboard 卡片已同步（task=${task.id}, card=${cardId} → ${workboardStatusOf(task.status)}）`);
  } catch (err) {
    deps.log.warn(`Workboard 卡片同步失败（fail-open；task=${task.id}）：${err instanceof Error ? err.message : String(err)}`);
  }
}
