/**
 * 目录浏览器（M1）：只允许在工作区边界内浏览。
 *
 * 路径校验在服务端做（`/api/fs/list` 用 checkPath），这里只负责展示和导航。
 * 点文件把相对路径加进输入框，方便对助手说「改这个文件」。
 */

import { useCallback, useEffect, useState } from 'react'
import { api, type FsListPayload, type FsEntry } from './api.ts'

export function FileBrowser({
  sessionId,
  onClose,
  onPick,
}: {
  sessionId: string
  onClose: () => void
  onPick: (relativePath: string) => void
}): React.JSX.Element {
  const [path, setPath] = useState('.')
  const [payload, setPayload] = useState<FsListPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(
    async (target: string): Promise<void> => {
      setLoading(true)
      setError(null)
      try {
        setPayload(await api.fsList(sessionId, target))
        setPath(target)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [sessionId],
  )

  useEffect(() => {
    void load('.')
  }, [load])

  const enter = (entry: FsEntry): void => {
    if (entry.type === 'dir') {
      const next = path === '.' ? entry.name : `${path}/${entry.name}`
      void load(next)
    } else {
      const relative = path === '.' ? entry.name : `${path}/${entry.name}`
      onPick(relative)
    }
  }

  const up = (): void => {
    if (path === '.') return
    const parts = path.split('/')
    parts.pop()
    void load(parts.length === 0 ? '.' : parts.join('/'))
  }

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="file-browser" onClick={(event) => event.stopPropagation()}>
        <header className="file-browser-head">
          <strong>文件</strong>
          <span className="mono muted file-browser-path" title={payload?.absolute ?? ''}>
            {path === '.' ? './' : `${path}/`}
          </span>
          <span className="spacer" />
          <button className="btn ghost small" onClick={up} disabled={path === '.'}>
            上一级
          </button>
          <button className="btn ghost small" onClick={onClose}>
            关闭
          </button>
        </header>

        {error !== null ? <div className="file-browser-error">{error}</div> : null}
        {loading ? <div className="file-browser-loading">正在读取…</div> : null}

        {payload !== null ? (
          <ul className="file-browser-list">
            {payload.entries.length === 0 ? (
              <li className="muted">（空目录）</li>
            ) : (
              payload.entries.map((entry) => (
                <li key={`${entry.type}:${entry.name}`}>
                  <button className="file-browser-item" onClick={() => enter(entry)}>
                    <span className="file-icon">{entry.type === 'dir' ? '📁' : '📄'}</span>
                    <span className="mono">{entry.name}</span>
                  </button>
                </li>
              ))
            )}
            {payload.truncated ? (
              <li className="muted">（目录内容超过 500 项，已截断）</li>
            ) : null}
          </ul>
        ) : null}

        <footer className="file-browser-foot muted">
          点目录进入，点文件把路径插入输入框。浏览范围限定在当前会话的工作区内。
        </footer>
      </div>
    </div>
  )
}
