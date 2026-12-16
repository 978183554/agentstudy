/**
 * 前端与内核之间唯一的说话方式。
 *
 * 规矩只有一条：**界面不许自己推导会话状态。**
 * 每次事件到达就重新问一次服务端「现在是什么样」，而不是在浏览器里再实现一遍
 * 「事件 → 消息」的换算。原因见 AGENTS.md 硬约束 3：投影逻辑只能有一份，
 * 在这里再写一遍就是第二个真相源，它们迟早会不一致，而那种 bug 极难查。
 */

export interface MessageBase {
  /** 这条消息自己的编号（由哪一条事件变出来），不是它在数组里的位置 */
  eventSeq: number
}

export interface TextBlock {
  kind: string
  text?: string
}

export type Message =
  | (MessageBase & { role: 'user'; text: string })
  | (MessageBase & { role: 'assistant'; blocks: TextBlock[] })
  | (MessageBase & { role: 'tool-call'; callId: string; name: string; args: unknown })
  | (MessageBase & { role: 'tool-result'; callId: string; blocks: TextBlock[]; isError: boolean })
  | (MessageBase & {
      role: 'compaction'
      fromSeq: number
      toSeq: number
      summary: string
    })

export interface ApprovalItem {
  requestId: string
  target: string
  args: unknown
}

export interface FsEntry {
  name: string
  type: 'dir' | 'file'
}

export interface FsListPayload {
  path: string
  absolute: string
  entries: FsEntry[]
  truncated: boolean
}

export interface TodoItem {
  text: string
  status: 'pending' | 'in_progress' | 'done'
}

export interface SessionDetail {
  sessionId: string
  lastSeq: number
  title: string | null
  workspace: string | null
  createdAt: number | null
  sandboxMode: string | null
  /** 这个会话当前用哪个模型；null 表示会话里还没记过 */
  model: string | null
  defaultModel: string
  messages: Message[]
  /** 任务账本投影（编排层写入的 task/* 事件折叠而来） */
  tasks: TaskItem[]
  /** 等待用户决定的审批请求 */
  pendingApprovals: ApprovalItem[]
  /** 主控的待办清单 */
  todos: TodoItem[]
}

export interface TaskCheck {
  name: string
  result: 'PASS' | 'FAIL' | 'SKIP'
  detail: string
}

export interface TaskVerdict {
  taskId: string
  verdict: 'PASS' | 'FAIL' | 'STALE' | 'NEED_HUMAN'
  checks: TaskCheck[]
  reasons: string[]
}

export interface TaskItem {
  taskId: string
  goal: string
  writeSet: string[]
  acceptance: { command: string; expectExit: number } | null
  baseCommit: string | null
  status: string
  childSessionId: string | null
  worktree: string | null
  result: {
    taskId: string
    status: string
    conclusion: string
    patch: string
    evidence: unknown[]
    assumptions: { path: string }[]
  } | null
  verdict: TaskVerdict | null
  applied: boolean
  reason: string | null
}

export interface SessionSummary {
  sessionId: string
  title: string
  createdAt: number
  updatedAt: number
  workspace: string
  model: string | null
}

export interface WorkspaceGroup {
  workspace: string
  updatedAt: number
  sessions: SessionSummary[]
}

export interface SessionsPayload {
  sessions: SessionSummary[]
  workspaces: WorkspaceGroup[]
  defaultWorkspace: string
}

export interface ModelOption {
  id: string
  name: string
}

export interface ModelsPayload {
  /** api = 官方接口给的实时列表；preset = 兜底 */
  source: 'api' | 'preset'
  reason?: string
  models: ModelOption[]
}

export interface SettingsPayload {
  hasApiKey: boolean
  apiKeyMasked: string | null
  apiKeySource: 'settings' | 'env' | 'none'
  defaultModel: string
  home: string
  envKeyPresent: boolean
}

export interface AppState {
  version: string
  model: string
  hasApiKey: boolean
  apiKeySource: 'settings' | 'env' | 'none'
  workspace: string
  home: string
  defaultSessionId: string
  node: string
  platform: string
}

/** 服务端明确说出的失败原因（不是网络断了） */
export class ApiError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(status: number, code: string | null, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  const text = await response.text()

  let parsed: unknown = null
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }

  if (!response.ok) {
    const record = (parsed ?? {}) as Record<string, unknown>
    const message =
      typeof record['error'] === 'string' ? record['error'] : `${response.status} 请求失败`
    const code = typeof record['code'] === 'string' ? record['code'] : null
    throw new ApiError(response.status, code, message)
  }

  return parsed as T
}

function post(path: string, body: unknown): Promise<never> {
  return request<never>(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export const api = {
  state: (): Promise<AppState> => request<AppState>('/api/state'),

  settings: (): Promise<SettingsPayload> => request<SettingsPayload>('/api/settings'),

  /** 只回传改动过的项：没提到的项服务端保持原样，避免把没展示的 key 又写回去一遍 */
  saveSettings: (patch: { apiKey?: string | null; model?: string | null }): Promise<SettingsPayload> =>
    post('/api/settings', patch) as unknown as Promise<SettingsPayload>,

  models: (): Promise<ModelsPayload> => request<ModelsPayload>('/api/models'),

  sessions: (): Promise<SessionsPayload> => request<SessionsPayload>('/api/sessions'),

  createSession: (input: {
    title?: string
    workspace?: string
    model?: string
  }): Promise<{ sessionId: string; title: string; workspace: string; model: string }> =>
    post('/api/sessions', input) as unknown as Promise<{
      sessionId: string
      title: string
      workspace: string
      model: string
    }>,

  session: (sessionId: string): Promise<SessionDetail> =>
    request<SessionDetail>(`/api/session?sessionId=${encodeURIComponent(sessionId)}`),

  sendMessage: (sessionId: string, text: string): Promise<{ seq: number }> =>
    post('/api/message', { sessionId, text }) as unknown as Promise<{ seq: number }>,

  /** 让模型回答。文字不从这里回来，走已经开着的事件流。 */
  startTurn: (sessionId: string): Promise<{ turn: number; model: string }> =>
    post('/api/turn', { sessionId }) as unknown as Promise<{ turn: number; model: string }>,

  abortTurn: (sessionId: string): Promise<{ aborted: boolean }> =>
    post('/api/turn/abort', { sessionId }) as unknown as Promise<{ aborted: boolean }>,

  decideApproval: (
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    scope: 'once' | 'session',
  ): Promise<{ seq: number }> =>
    post('/api/approval', { sessionId, requestId, decision, scope }) as unknown as Promise<{
      seq: number
    }>,

  fsList: (sessionId: string, path: string): Promise<FsListPayload> =>
    request<FsListPayload>(
      `/api/fs/list?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`,
    ),

  setSandbox: (
    sessionId: string,
    mode: 'read-only' | 'workspace-write' | 'danger-full-access',
  ): Promise<{ sessionId: string; mode: string; seq: number }> =>
    post('/api/session/sandbox', { sessionId, mode }) as unknown as Promise<{
      sessionId: string
      mode: string
      seq: number
    }>,

  setModel: (sessionId: string, model: string): Promise<{ model: string; seq: number }> =>
    post('/api/session/model', { sessionId, model }) as unknown as Promise<{
      model: string
      seq: number
    }>,
}
