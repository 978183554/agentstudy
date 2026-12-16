import type { SessionSummary, WorkspaceGroup } from './api.ts'

interface SidebarProps {
  readonly workspaces: WorkspaceGroup[]
  readonly currentSessionId: string | null
  readonly defaultWorkspace: string
  readonly onNew: () => void
  readonly onPick: (sessionId: string) => void
  readonly onOpenSettings: () => void
}

/** 会话标题下面那行小字：模型 + 时间。让人一眼看出这条会话是什么时候、用什么干的。 */
function subtitle(session: SessionSummary): string {
  const when = formatWhen(session.updatedAt)
  const model = session.model ?? '未记录模型'
  return `${model} · ${when}`
}

function formatWhen(ms: number): string {
  const diff = Date.now() - ms
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour

  if (diff < minute) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`
  return new Date(ms).toLocaleDateString('zh-CN')
}

/** 目录名，用来当分组标题；只显示最后两段，太长的路径没人看得下去 */
function tailOfPath(path: string): string {
  const parts = path.split(/[\\/]+/).filter((p) => p.length > 0)
  if (parts.length === 0) return path
  return parts.slice(-2).join('/')
}

export function Sidebar(props: SidebarProps): React.JSX.Element {
  const { workspaces, currentSessionId, defaultWorkspace } = props

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <span className="brand">
          <span className="brand-mark">◆</span> Agent
        </span>
        <span className="brand-tag">本地</span>
      </div>

      <button className="new-session" onClick={props.onNew}>
        <span className="plus">＋</span> 新会话
      </button>

      <button className="sidebar-item" onClick={props.onOpenSettings}>
        <span className="icon">⚙</span> 设置
      </button>

      <div className="sidebar-scroll">
        {workspaces.length === 0 ? (
          <div className="sidebar-empty">还没有会话。点上面的「新会话」开始。</div>
        ) : (
          workspaces.map((group) => (
            <section className="ws-group" key={group.workspace}>
              <div className="ws-head" title={group.workspace}>
                <span className="icon">🗀</span>
                <span className="ws-name">{tailOfPath(group.workspace)}</span>
                <span className="ws-count">{group.sessions.length}</span>
              </div>
              <ul className="ws-sessions">
                {group.sessions.map((session) => (
                  <li key={session.sessionId}>
                    <button
                      className={`session-item${session.sessionId === currentSessionId ? ' current' : ''}`}
                      onClick={() => props.onPick(session.sessionId)}
                      title={session.sessionId}
                    >
                      <span className="session-title">{session.title}</span>
                      <span className="session-sub">{subtitle(session)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>

      <div className="sidebar-foot" title={defaultWorkspace}>
        <span className="icon">🗀</span>
        <span className="mono small">{tailOfPath(defaultWorkspace)}</span>
      </div>
    </aside>
  )
}
