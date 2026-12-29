/**
 * runner/acp-spawn.ts — 官方 ACP 通道 spawn 计划组装（02 §2；03 §2.3 派单通道）。
 *
 * thinShell 模式（03 §2.3）：插件只返回 spawn 计划对象，由宿主执行
 * （OpenClaw 官方 sessions_spawn(runtime:"acp") → acpx 后端 → opencode serve），
 * 插件不代跑进程——台账靠 lifecycle 流 + 钩子采集（P0-3 接入）。
 *
 * 参数来自 tag-resolver 输出（core/types.ResolvedDispatch，三级合并产物）。
 * 组装是纯函数 + fail-loud 校验：空任务书/空 cwd/非法 timeout 当场报错，
 * 不产出坏计划流入宿主（10-13 吞错专项口径：动作类失败必须显性）。
 *
 * 计划对象形状以任务书为准：
 * { runtime:"acp", agentId, cwd, label, runTimeoutSeconds, taskText, resumeSessionId? }
 * —— model/confirm/env 不进计划：confirm 由确认闸门（P0-3）前置处理，
 *    env 由 headless 兜底通道消费，model 留待 tools 层按宿主能力透传。
 */

import type { ResolvedDispatch } from '../core/types.js';

export interface AcpSpawnPlan {
  runtime: 'acp';
  /** 执行人格（标签 agent 引用）；null = 通用人格，宿主用默认 */
  agentId: string | null;
  cwd: string;
  /** 任务标签（宿主 UI/台账定位键） */
  label: string;
  runTimeoutSeconds: number;
  taskText: string;
  /** 断点续接：复用既有 opencode 会话 id（02 §2.3「续接是断点重跑的基础」） */
  resumeSessionId?: string;
}

export class SpawnPlanError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = 'SpawnPlanError';
    this.field = field;
  }
}

export interface AcpSpawnPlanOptions {
  /** 显式标签覆盖（默认 hboc:<tag>，无标签任务为 hboc:notag） */
  label?: string;
  /** 续接会话 id；undefined/空串 = 不续接（字段整体缺席，保持任务书形状） */
  resumeSessionId?: string | null;
}

/**
 * 组装官方 ACP spawn 计划（thinShell）：返回计划对象给调用方，不直接执行。
 */
export function buildAcpSpawnPlan(
  resolved: ResolvedDispatch,
  taskText: string,
  options: AcpSpawnPlanOptions = {},
): AcpSpawnPlan {
  const text = typeof taskText === 'string' ? taskText.trim() : '';
  if (text === '') {
    throw new SpawnPlanError('taskText', '任务书文本为空——拒绝派空任务（fail-loud）');
  }

  const cwd = typeof resolved.cwd === 'string' ? resolved.cwd.trim() : '';
  if (cwd === '') {
    throw new SpawnPlanError('cwd', '派单 cwd 为空——tag-resolver 产物异常（cwd 由 tag-resolver 保证非空，此为防御性校验，01 §1.1）');
  }

  if (!Number.isFinite(resolved.timeoutMs) || resolved.timeoutMs < 1000) {
    throw new SpawnPlanError('timeoutMs', `派单超时非法：${String(resolved.timeoutMs)}——须 ≥1000ms（三级合并产物应已保证，此为防御性校验）`);
  }
  const runTimeoutSeconds = Math.max(1, Math.round(resolved.timeoutMs / 1000));

  const label = (options.label ?? `hboc:${resolved.tag === '' ? 'notag' : resolved.tag}`).trim();
  if (label === '') {
    throw new SpawnPlanError('label', '任务标签为空——显式 label 不允许空白串');
  }

  const agentId = typeof resolved.agent === 'string' && resolved.agent.trim() !== '' ? resolved.agent.trim() : null;

  const plan: AcpSpawnPlan = {
    runtime: 'acp',
    agentId,
    cwd,
    label,
    runTimeoutSeconds,
    taskText: text,
  };

  const resumeSessionId = options.resumeSessionId?.trim();
  if (resumeSessionId !== undefined && resumeSessionId !== '') {
    plan.resumeSessionId = resumeSessionId;
  }

  return plan;
}
