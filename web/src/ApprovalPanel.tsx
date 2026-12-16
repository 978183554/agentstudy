/**
 * 审批面板：等待用户点头的工具调用（例如子 Agent 要跑一条命令）。
 *
 * 决定写回日志（approval/decision），turn 层轮询到决定才继续执行。
 * 界面不替用户做决定；没人点就一直等，超时或被取消按拒绝处理。
 */

import { useState } from 'react'
import type { ApprovalItem } from './api.ts'

export function ApprovalPanel({
  approvals,
  onDecide,
}: {
  approvals: readonly ApprovalItem[]
  onDecide: (
    requestId: string,
    decision: 'allow' | 'deny',
    scope: 'once' | 'session',
  ) => Promise<void>
}): React.JSX.Element | null {
  const [busy, setBusy] = useState<string | null>(null)

  if (approvals.length === 0) return null

  const act = async (
    requestId: string,
    decision: 'allow' | 'deny',
    scope: 'once' | 'session',
  ): Promise<void> => {
    setBusy(requestId)
    try {
      await onDecide(requestId, decision, scope)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="approval-panel">
      {approvals.map((approval) => (
        <div key={approval.requestId} className="approval-card">
          <div className="approval-title">需要你的批准</div>
          <div className="approval-target mono">{approval.target}</div>
          <div className="approval-actions">
            <button
              className="btn small"
              disabled={busy === approval.requestId}
              onClick={() => void act(approval.requestId, 'allow', 'once')}
            >
              允许一次
            </button>
            <button
              className="btn ghost small"
              disabled={busy === approval.requestId}
              onClick={() => void act(approval.requestId, 'allow', 'session')}
            >
              本会话总是允许
            </button>
            <button
              className="btn ghost small"
              disabled={busy === approval.requestId}
              onClick={() => void act(approval.requestId, 'deny', 'once')}
            >
              拒绝
            </button>
          </div>
        </div>
      ))}
    </section>
  )
}
