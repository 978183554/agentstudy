/**
 * 任务面板：展示当前会话的任务账本（由 task/* 事件投影而来）。
 *
 * 界面不推导状态：tasks 直接从 /api/session 拿，服务端每次事件到达后刷新。
 */

import type { TaskItem } from './api.ts'

const STATUS_TEXT: Record<string, string> = {
  QUEUED: '排队',
  RUNNING: '运行中',
  RETURNED: '已返回',
  ACCEPTED: '校验通过',
  APPLIED: '已应用',
  DONE: '完成',
  FAILED: '失败',
  STALE: '依赖已变',
  NEED_HUMAN: '待人工',
  CANCELLED: '已取消',
  UNKNOWN: '状态未知',
}

const STATUS_CLASS: Record<string, string> = {
  QUEUED: 'wait',
  RUNNING: 'wait',
  RETURNED: 'wait',
  ACCEPTED: 'ok',
  APPLIED: 'ok',
  DONE: 'ok',
  FAILED: 'bad',
  STALE: 'bad',
  NEED_HUMAN: 'bad',
  CANCELLED: 'muted',
  UNKNOWN: 'muted',
}

export function TaskPanel({ tasks }: { tasks: readonly TaskItem[] }): React.JSX.Element | null {
  if (tasks.length === 0) return null
  return (
    <section className="tasks-panel">
      <details open>
        <summary className="tasks-summary">
          任务 <span className="muted">{tasks.length}</span>
        </summary>
        <ul className="tasks-list">
          {tasks.map((task) => (
            <li key={task.taskId} className="task-row">
              <span className={`task-badge ${STATUS_CLASS[task.status] ?? ''}`}>
                {STATUS_TEXT[task.status] ?? task.status}
              </span>
              <span className="task-id mono">{task.taskId}</span>
              <span className="task-goal" title={task.goal}>
                {task.goal}
              </span>
              {task.reason !== null && task.reason.length > 0 ? (
                <span className="task-reason" title={task.reason}>
                  {task.reason}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      </details>
    </section>
  )
}
