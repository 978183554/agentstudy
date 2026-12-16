/**
 * 权限层：审批。
 *
 * 只回答两个问题：
 *   1. 这次工具调用需不需要用户点头？（按会话当前的沙箱模式决定）
 *   2. 需要的话，怎么把请求变成一条日志事件、再等一个决定？
 *
 * 审批状态也在日志里（`approval/request` / `approval/decision`）——
 * 权限状态不允许在内存里另存一份（AGENTS.md 硬约束 3）。
 * 「本会话总是允许」也是从日志里的历史决定推导出来的。
 */

import { randomUUID } from 'node:crypto'
import type { SessionLog } from '../session/log.ts'
import type { SessionState } from '../session/projection.ts'
import type { SandboxMode } from '../session/types.ts'

export interface ApprovalRequestInput {
  readonly toolName: string
  /** 人类可读的待批动作，例如 "run_command: npm test" */
  readonly target: string
  readonly args: unknown
}

/** turn 层注入的审批入口：等一个决定（或把请求写进某个日志后等待）。 */
export type ApprovalHandler = (
  input: ApprovalRequestInput,
  signal: AbortSignal,
) => Promise<'allow' | 'deny'>

/** 没人回答时不能永远挂着：到点按拒绝处理（AGENTS.md 硬约束 6）。 */
const DECISION_TIMEOUT_MS = 5 * 60 * 1000
const POLL_MS = 100

/**
 * 哪些工具调用在当前模式下需要审批？
 *
 * - 只读 / 未设置：工具自己去拒绝（写操作根本不该发生），这里不打扰用户。
 * - 可写工作区：`run_command` 能执行任意命令，必须每次由用户点头（同一会话里
 *   批准过的同一条命令由「本会话总是允许」放行）。
 * - 完全权限：用户已经明确放开，不再问。
 */
export function toolNeedsApproval(toolName: string, mode: SandboxMode | null): boolean {
  if (mode !== 'workspace-write') return false
  return toolName === 'run_command'
}

/** 这个会话里有没有人对同一条动作说过「本会话总是允许」。 */
export function hasSessionApproval(state: SessionState, target: string): boolean {
  for (const approval of Object.values(state.approvals)) {
    if (approval.decision === 'allow' && approval.scope === 'session' && approval.target === target) {
      return true
    }
  }
  return false
}

/**
 * 把审批请求写进给定会话日志，并等到决定落盘。
 *
 * 返回 'allow' 才执行；'deny'、超时、被取消都算拒绝。
 */
export async function requestApprovalOnLog(
  log: SessionLog,
  input: ApprovalRequestInput,
  signal: AbortSignal,
): Promise<'allow' | 'deny'> {
  if (hasSessionApproval(log.state, input.target)) return 'allow'

  const requestId = `appr-${randomUUID()}`
  log.append('approval/request', { requestId, target: input.target, args: input.args })

  const deadline = Date.now() + DECISION_TIMEOUT_MS
  for (;;) {
    const record = log.state.approvals[requestId]
    if (record?.decision === 'allow') return 'allow'
    if (record?.decision === 'deny') return 'deny'

    if (signal.aborted || Date.now() >= deadline) {
      // 按拒绝收口，并补一条决定事件，避免界面永远挂着一个待批请求
      if (record?.decision === null) {
        log.append('approval/decision', { requestId, decision: 'deny', scope: 'once' })
      }
      return 'deny'
    }
    await sleep(POLL_MS)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
