/**
 * 主界面：左边会话列表，右边对话，设置走抽屉，新建会话走弹窗。
 *
 * 一条铁律（见 AGENTS.md 硬约束 3）：**界面不自己推导会话状态。**
 * 每次事件到达、每次切换会话，都重新问一次服务端「现在是什么样」。
 * 代价是多几次请求，换来的是"投影逻辑只有一份" —— 在浏览器里再实现一遍
 * 「事件 → 消息」的换算，就是第二个真相源，它和服务端不一致的那天极难查。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, type ModelOption, type SessionDetail, type SessionsPayload, type SettingsPayload } from './api.ts'
import { ApprovalPanel } from './ApprovalPanel.tsx'
import { FileBrowser } from './FileBrowser.tsx'
import { MessageRow } from './MessageRow.tsx'
import { NewSessionDialog } from './NewSessionDialog.tsx'
import { SettingsPanel } from './SettingsPanel.tsx'
import { Sidebar } from './Sidebar.tsx'
import { TaskPanel } from './TaskPanel.tsx'
import { TodoPanel } from './TodoPanel.tsx'
import { useSessionStream } from './useSessionStream.ts'

const LAST_SESSION_KEY = 'agent.lastSessionId'

export function App(): React.JSX.Element {
  const [sessions, setSessions] = useState<SessionsPayload | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [detail, setDetail] = useState<SessionDetail | null>(null)
  const [models, setModels] = useState<{
    list: ModelOption[]
    source: 'api' | 'preset'
    reason: string | null
  }>({ list: [], source: 'preset', reason: null })
  const [settings, setSettings] = useState<SettingsPayload | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showNewSession, setShowNewSession] = useState(false)
  const [showFiles, setShowFiles] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const loading = useRef(false)
  const dirty = useRef(false)
  /** loadDetail 的最新版本：流回调里要用，但不想因为它变化而重建连接 */
  const loadDetailRef = useRef<(id: string) => Promise<void>>(async () => {})

  // ---------------------------------------------------------------------
  // 取数
  // ---------------------------------------------------------------------

  const loadSessions = useCallback(async (): Promise<SessionsPayload> => {
    const payload = await api.sessions()
    setSessions(payload)
    return payload
  }, [])

  const loadSettings = useCallback(async (): Promise<void> => {
    setSettings(await api.settings())
  }, [])

  const loadModels = useCallback(async (): Promise<void> => {
    try {
      const payload = await api.models()
      setModels({
        list: payload.models,
        source: payload.source,
        reason: payload.reason ?? null,
      })
    } catch {
      // 拉不到模型列表不该挡住整个界面：至少还能手填
      setModels({ list: [], source: 'preset', reason: '拉取失败' })
    }
  }, [])

  /** 拉一次会话详情。并发请求合并成一次，避免一堆事件把服务端打爆。 */
  const loadDetail = useCallback(async (id: string): Promise<void> => {
    if (loading.current) {
      dirty.current = true
      return
    }
    loading.current = true
    try {
      const next = await api.session(id)
      setDetail(next)
      setProblem(null)
      // 会话能打开，说明它没被别的进程占着、内容也没坏
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'busy' || err.code === 'corrupt')) {
        setProblem(err.message)
      } else if (err instanceof ApiError && err.code === 'not-found') {
        setProblem('这个会话不存在了。从左边挑一个别的，或者新建一个。')
      } else {
        setProblem(err instanceof Error ? err.message : String(err))
      }
    } finally {
      loading.current = false
      if (dirty.current) {
        dirty.current = false
        void loadDetail(id)
      }
    }
  }, [])

  // ---------------------------------------------------------------------
  // 启动：先问服务端"我在哪个会话"，再拉那一个
  // ---------------------------------------------------------------------

  useEffect(() => {
    let cancelled = false

    void (async () => {
      try {
        const state = await api.state()
        const [payload] = await Promise.all([loadSessions(), loadSettings()])
        void loadModels()
        if (cancelled) return

        const remembered = localStorage.getItem(LAST_SESSION_KEY)
        const exists =
          remembered !== null &&
          payload.sessions.some((s) => s.sessionId === remembered)

        const initial = exists && remembered !== null ? remembered : state.defaultSessionId
        setSessionId(initial)
        await loadDetail(initial)
      } catch (err) {
        if (!cancelled) setProblem(err instanceof Error ? err.message : String(err))
      }
    })()

    return () => {
      cancelled = true
    }
  }, [loadSessions, loadSettings, loadModels, loadDetail])

  // ---------------------------------------------------------------------
  // 事件流
  // ---------------------------------------------------------------------
  //
  // 这里只做一件事：收到任何"有新东西了"的信号，就重新问一次服务端要权威状态。
  // 界面的临时状态（模型正在吐的字）由 useSessionStream 管，不和服务端状态混在一起。

  const settle = useCallback((): void => {
    if (sessionId !== null) void loadDetailRef.current(sessionId)
    void loadSessions()
  }, [sessionId, loadSessions])

  const { live, connected, stopTurn } = useSessionStream(sessionId, settle)

  useEffect(() => {
    if (sessionId !== null) localStorage.setItem(LAST_SESSION_KEY, sessionId)
  }, [sessionId])

  // ---------------------------------------------------------------------
  // 自动滚到底，但**用户往上翻的时候不抢滚动条**
  // ---------------------------------------------------------------------

  const streamRef = useRef<HTMLDivElement | null>(null)
  const stuckToBottom = useRef(true)

  const onStreamScroll = useCallback((): void => {
    const element = streamRef.current
    if (element === null) return
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    stuckToBottom.current = distance < 80
  }, [])

  useEffect(() => {
    const element = streamRef.current
    if (element === null || !stuckToBottom.current) return
    element.scrollTop = element.scrollHeight
  }, [detail, live.text, live.thinking, live.phase])

  // 实时回调里要用最新的 loadDetail，但不能让它变化去重建事件流连接
  useEffect(() => {
    loadDetailRef.current = loadDetail
  }, [loadDetail])

  // ---------------------------------------------------------------------
  // 动作
  // ---------------------------------------------------------------------

  const pickSession = useCallback(
    (id: string): void => {
      if (id === sessionId) return
      setSessionId(id)
      setDetail(null)
      setProblem(null)
      stuckToBottom.current = true
    },
    [sessionId],
  )

  /**
   * 发一句话。
   *
   * 两步是分开的，而且第一步失败不阻止第二步 —— 你说的话**一定要进日记**。
   * 就算模型调不通，那句话也该留在会话里，而不是"因为没能回答所以连你说过什么都不算"。
   */
  const submit = useCallback(async (): Promise<void> => {
    const text = draft.trim()
    if (text.length === 0 || sessionId === null || sending) return

    setSending(true)
    setProblem(null)
    stuckToBottom.current = true

    try {
      await api.sendMessage(sessionId, text)
      setDraft('')
      await loadDetailRef.current(sessionId)
      void loadSessions()
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
      setSending(false)
      return
    }

    try {
      await api.startTurn(sessionId)
    } catch (err) {
      // 模型没答成不影响"你的话已经记下了"这件事
      setProblem(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }, [draft, sessionId, sending, loadSessions])

  const stop = useCallback(async (): Promise<void> => {
    try {
      await stopTurn()
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
    }
  }, [stopTurn])

  const createSession = useCallback(
    async (input: { title: string; workspace: string; model: string }): Promise<void> => {
      const created = await api.createSession(input)
      setShowNewSession(false)
      await loadSessions()
      pickSession(created.sessionId)
    },
    [loadSessions, pickSession],
  )

  const saveSettings = useCallback(
    async (patch: { apiKey?: string | null; model?: string | null }): Promise<void> => {
      const next = await api.saveSettings(patch)
      setSettings(next)
      // 换了 key 可能就多出/少掉一些模型，顺便刷一次列表
      if (patch.apiKey !== undefined) void loadModels()
    },
    [loadModels],
  )

  const switchModel = useCallback(
    async (model: string): Promise<void> => {
      if (sessionId === null || model.length === 0) return
      try {
        await api.setModel(sessionId, model)
        await Promise.all([loadDetail(sessionId), loadSessions()])
      } catch (err) {
        setProblem(err instanceof Error ? err.message : String(err))
      }
    },
    [sessionId, loadDetail, loadSessions],
  )

  const switchSandbox = useCallback(
    async (mode: 'read-only' | 'workspace-write' | 'danger-full-access'): Promise<void> => {
      if (sessionId === null) return
      try {
        await api.setSandbox(sessionId, mode)
        await loadDetail(sessionId)
      } catch (err) {
        setProblem(err instanceof Error ? err.message : String(err))
      }
    },
    [sessionId, loadDetail],
  )

  const decideApproval = useCallback(
    async (
      requestId: string,
      decision: 'allow' | 'deny',
      scope: 'once' | 'session',
    ): Promise<void> => {
      if (sessionId === null) return
      try {
        await api.decideApproval(sessionId, requestId, decision, scope)
        await loadDetail(sessionId)
      } catch (err) {
        setProblem(err instanceof Error ? err.message : String(err))
      }
    },
    [sessionId, loadDetail],
  )

  const pickFile = useCallback((relativePath: string): void => {
    setDraft((prev) => {
      const prefix = prev.length === 0 || /\s$/.test(prev) ? prev : `${prev} `
      return `${prefix}${relativePath}`
    })
    setShowFiles(false)
  }, [])

  // ---------------------------------------------------------------------
  // 画
  // ---------------------------------------------------------------------

  const messages = detail?.messages ?? []
  const currentModel = detail?.model ?? detail?.defaultModel ?? settings?.defaultModel ?? '—'
  const workspaces = sessions?.workspaces ?? []

  return (
    <div className="app">
      <Sidebar
        workspaces={workspaces}
        currentSessionId={sessionId}
        defaultWorkspace={sessions?.defaultWorkspace ?? ''}
        onNew={() => setShowNewSession(true)}
        onPick={pickSession}
        onOpenSettings={() => setShowSettings(true)}
      />

      <div className="main">
        <header className="topbar">
          <span className="topbar-title">{detail?.title ?? 'Agent'}</span>
          {detail?.workspace !== null && detail?.workspace !== undefined ? (
            <span className="chip mono" title={detail.workspace}>
              {detail.workspace}
            </span>
          ) : null}
          <span className="spacer" />
          <span className={`dot ${connected ? 'open' : 'closed'}`} />
          <span className="muted">{connected ? '已连接' : '已断开（自动重连）'}</span>
          <span className="muted mono">seq {detail?.lastSeq ?? 0}</span>
          <button className="icon-btn" onClick={() => setShowSettings(true)} title="设置">
            ⚙
          </button>
          <button
            className="icon-btn"
            onClick={() => setShowFiles(true)}
            title="浏览工作区文件"
            disabled={sessionId === null}
          >
            📁
          </button>
        </header>

        {problem !== null ? (
          <div className="banner bad">
            <span>{problem}</span>
            <button className="btn ghost small" onClick={() => setProblem(null)}>
              知道了
            </button>
          </div>
        ) : null}

        {live.lastError !== null ? (
          <div className="banner bad">
            <span>{live.lastError}</span>
          </div>
        ) : null}

        {live.lastReason === 'length' ? (
          <div className="banner">
            <span>这次回答顶到了输出上限，被截断了。可以让我接着写。</span>
          </div>
        ) : null}

        {settings !== null && !settings.hasApiKey ? (
          <div className="banner">
            <span>还没配置 API key。现在能记录对话，但模型还调不通。</span>
            <button className="btn small" onClick={() => setShowSettings(true)}>
              去设置
            </button>
          </div>
        ) : null}

        {live.lastUsage !== null && live.phase === 'idle' ? (
          <div className="usage mono">
            <span>上一轮：提示 {live.lastUsage.promptTokens} tokens</span>
            <span>输出 {live.lastUsage.completionTokens}</span>
            <span className={live.lastUsage.cacheHitTokens > 0 ? 'hit' : ''}>
              缓存命中 {live.lastUsage.cacheHitTokens}
              {live.lastUsage.cacheHitTokens + live.lastUsage.cacheMissTokens > 0
                ? `（${Math.round((live.lastUsage.cacheHitTokens / (live.lastUsage.cacheHitTokens + live.lastUsage.cacheMissTokens)) * 100)}%）`
                : ''}
            </span>
            {live.usedTools.length > 0 ? (
              <span className="tools">
                工具：
                {live.usedTools
                  .map((t) => `${t.name}${t.isError ? '(失败)' : ''} ${(t.durationMs / 1000).toFixed(1)}s`)
                  .join(' · ')}
              </span>
            ) : null}
            <button className="icon-btn tiny" onClick={settle} title="刷新">
              ↻
            </button>
          </div>
        ) : null}

        {live.runningTools.length > 0 ? (
          <div className="banner working">
            <span className="spinner" />
            <span>
              正在运行：<strong>{live.runningTools.join('、')}</strong>
            </span>
            <span className="muted">工具可能跑一会儿，比如测试或构建</span>
          </div>
        ) : null}

        <ApprovalPanel
          approvals={detail?.pendingApprovals ?? []}
          onDecide={decideApproval}
        />

        <TodoPanel todos={detail?.todos ?? []} />

        <TaskPanel tasks={detail?.tasks ?? []} />

        <main className="stream" ref={streamRef} onScroll={onStreamScroll}>
          <div className="stream-inner">
            {sessionId === null ? (
              <div className="empty">正在准备会话…</div>
            ) : messages.length === 0 && live.phase === 'idle' ? (
              <div className="empty">
                还没有消息。在下面说点什么。
                <div className="empty-sub">它会读你的文件、改代码、跑命令。</div>
              </div>
            ) : (
              messages.map((message) => <MessageRow key={message.eventSeq} message={message} />)
            )}

            {/* 正在回答：这一段**不是**日记里的内容，是模型正在吐的字。
                定稿一到（上面的 session 事件）就会消失，换成正式那一条。 */}
            {live.phase !== 'idle' ? (
              <article className="msg assistant streaming">
                <div className="role">
                  助手
                  <span className="seq">
                    {live.phase === 'waiting' ? '正在思考…' : '正在回答…'}
                    {live.model !== null ? ` · ${live.model}` : ''}
                  </span>
                </div>
                {live.thinking.length > 0 ? (
                  <details className="fold thinking">
                    <summary>
                      思考过程 <span className="muted">{live.thinking.length} 字</span>
                    </summary>
                    <div className="body">{live.thinking}</div>
                  </details>
                ) : null}
                {live.text.length > 0 ? (
                  <div className="body">
                    {live.text}
                    <span className="caret" />
                  </div>
                ) : live.phase === 'waiting' ? (
                  <div className="body muted">…</div>
                ) : null}
              </article>
            ) : null}
          </div>
        </main>

        <div className="composer">
          <div className="composer-inner">
            <div className="composer-box">
              <textarea
                value={draft}
                placeholder="说点什么…（Enter 发送，Shift+Enter 换行）"
                rows={1}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    void submit()
                  }
                }}
              />
              <div className="composer-tools">
                <label className="model-pick" title="权限模式：默认只读；可写工作区才能改文件">
                  <select
                    value={detail?.sandboxMode ?? 'read-only'}
                    onChange={(event) => {
                      void switchSandbox(
                        event.target.value as 'read-only' | 'workspace-write' | 'danger-full-access',
                      )
                    }}
                    disabled={sessionId === null}
                  >
                    <option value="read-only">只读</option>
                    <option value="workspace-write">可写工作区</option>
                    <option value="danger-full-access">完全放开</option>
                  </select>
                </label>
                <label className="model-pick" title="换这个会话的模型（会被记进历史）">
                  <select
                    value={models.list.some((m) => m.id === currentModel) ? currentModel : ''}
                    onChange={(event) => {
                      const value = event.target.value
                      if (value.length > 0) void switchModel(value)
                    }}
                    disabled={sessionId === null}
                  >
                    {models.list.some((m) => m.id === currentModel) ? null : (
                      <option value="">{currentModel}</option>
                    )}
                    {models.list.map((model) => (
                      <option key={model.id} value={model.id}>
                        {model.name}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="spacer" />
                {live.phase !== 'idle' ? (
                  <button className="stop" onClick={() => void stop()} title="停止回答">
                    ■ 停止
                  </button>
                ) : (
                  <button
                    className="send"
                    onClick={() => void submit()}
                    disabled={sending || draft.trim().length === 0 || sessionId === null}
                    title="发送"
                  >
                    ↑
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {showSettings ? (
        <SettingsPanel
          settings={settings}
          models={models.list}
          modelsSource={models.source}
          modelsReason={models.reason}
          onClose={() => setShowSettings(false)}
          onSave={saveSettings}
        />
      ) : null}

      {showNewSession ? (
        <NewSessionDialog
          defaultWorkspace={sessions?.defaultWorkspace ?? ''}
          defaultModel={settings?.defaultModel ?? ''}
          models={models.list}
          onCancel={() => setShowNewSession(false)}
          onCreate={createSession}
        />
      ) : null}

      {showFiles && sessionId !== null ? (
        <FileBrowser
          sessionId={sessionId}
          onClose={() => setShowFiles(false)}
          onPick={pickFile}
        />
      ) : null}
    </div>
  )
}
