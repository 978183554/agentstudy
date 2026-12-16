/**
 * 投影：一串事件 → 现在的状态。
 *
 * 这是记忆层真正的难点所在，也是整个架构的地基：
 *
 *   **状态不存，只算。**
 *
 * 三条禁令（见 AGENTS.md 硬约束 3）：
 *   不许看时钟、不许读文件、不许用随机数。
 *   同样一串事件，永远念出同样的结果 —— 否则「回放」这件事就不成立，
 *   而回放一旦不成立，刷新不丢、崩溃恢复、压缩可逆、会话分叉全都跟着失效。
 *
 * `applyEvent` 是唯一的状态迁移单元；全量重放就是 events.reduce(applyEvent)。
 * 全量与增量共用这一份代码，不存在「两套逻辑对不上」的可能。
 */

import {
  isEventType,
  type AgentResultData,
  type ContentBlock,
  type RawEvent,
  type SandboxMode,
  type Seq,
  type SessionMetaData,
  type SessionEventType,
  type TaskAcceptanceData,
  type TaskStatus,
  type TodoItemData,
  type VerdictData,
} from './types.ts'

/**
 * 会话状态里的一条消息。刻意保持与事件一一对应，不提前翻译成模型的消息格式。
 *
 * `eventSeq` 是这条消息**自己的身份**（它由哪一条事件变出来），不是它在数组里的位置。
 * 这个区别很要紧：位置是列表的属性，列表一变位置就变；序号是永久身份。
 * 界面靠它判断「这条我已经画过了」，缺了它就只能拿位置顶替 —— 于是同一句话
 * 会在两条不同的取数路径上被当成两条不同的消息（S2.6 修的就是这个）。
 */
export type Message =
  | { readonly role: 'user'; readonly eventSeq: Seq; readonly text: string }
  | { readonly role: 'assistant'; readonly eventSeq: Seq; readonly blocks: readonly ContentBlock[] }
  | {
      readonly role: 'tool-call'
      readonly eventSeq: Seq
      readonly callId: string
      readonly name: string
      readonly args: unknown
    }
  | {
      readonly role: 'tool-result'
      readonly eventSeq: Seq
      readonly callId: string
      readonly blocks: readonly ContentBlock[]
      readonly isError: boolean
      /** 稳定的机器可读错误码；成功时为 null */
      readonly code?: string | null
      readonly durationMs?: number
    }
  | {
      /**
       * 压缩摘要。它不是对话的一方，而是"前面被压缩区间的替身"，
       * 原文事件仍然完整留在日志里，可以用 `read_history` 工具展开。
       */
      readonly role: 'compaction'
      readonly eventSeq: Seq
      readonly fromSeq: Seq
      readonly toSeq: Seq
      readonly summary: string
    }

/** 审批面板里的一条待决 / 已决请求。由 approval/* 事件折叠出来。 */
export interface ApprovalView {
  readonly requestId: string
  readonly target: string
  readonly args: unknown
  readonly decision: 'allow' | 'deny' | null
  readonly scope: 'once' | 'session' | null
}

/** 会进入模型上下文的一条消息。`deriveMessages` 返回的就是它。 */
export type SessionMessage = Message

/**
 * 任务账本里的一条记录 —— 由 `task/*` 事件折叠出来的投影。
 *
 * 它不是存起来的另一个真相源：删掉这份 state，用日志重放必须得到同样的结果。
 */
export interface TaskView {
  readonly taskId: string
  readonly goal: string
  readonly writeSet: readonly string[]
  readonly acceptance: TaskAcceptanceData | null
  readonly baseCommit: string | null
  readonly status: TaskStatus
  readonly childSessionId: string | null
  readonly worktree: string | null
  readonly result: AgentResultData | null
  readonly verdict: VerdictData | null
  readonly applied: boolean
  readonly reason: string | null
}

export interface SessionState {
  readonly lastSeq: Seq
  readonly meta: SessionMetaData | null
  /** 会送给模型的部分。只有下面白名单里的事件能改变它。 */
  readonly messages: readonly Message[]
  /** 任务账本（只用于控制面与界面；不会进入模型上下文） */
  readonly tasks: Readonly<Record<string, TaskView>>
  /** 审批请求（控制面；不进入模型上下文） */
  readonly approvals: Readonly<Record<string, ApprovalView>>
  /** 主控的待办清单（控制面；不进入模型上下文） */
  readonly todos: readonly TodoItemData[]
  readonly openTurn: number | null
  readonly lastStep: number | null
  readonly sandboxMode: SandboxMode | null
  /** 当前这个会话用哪个模型。由 `model/change` 事件决定，新建会话时是 null。 */
  readonly model: string | null
}

export const INITIAL_STATE: SessionState = {
  lastSeq: 0,
  meta: null,
  messages: [],
  tasks: {},
  approvals: {},
  todos: [],
  openTurn: null,
  lastStep: null,
  sandboxMode: null,
  model: null,
}

/**
 * 会进入模型上下文的事件类型。
 *
 * 这个集合是「模型能看到什么」的唯一权威答案。把它显式列出来而不是散落在
 * 各处判断，是因为「哪些东西会被模型看到」必须是能一眼看完、能被机器检查的。
 * 验收第 5 条就是拿它做属性测试：不在集合里的事件，一条都不许改动 messages。
 */
export const MESSAGE_EVENT_TYPES: ReadonlySet<SessionEventType> = new Set<SessionEventType>([
  'user/message',
  'assistant/frame',
  'tool/call',
  'tool/result',
  'compaction',
])

/**
 * 把一条事件叠到状态上。
 *
 * 不认识的事件（RawEvent 的 type 不在词汇表里）会走到最后直接返回 ——
 * 只推进 lastSeq，不改任何状态。这是「ignorable 事件原样留在日志里」的另一半。
 */
export function applyEvent(state: SessionState, event: RawEvent): SessionState {
  const next: SessionState = { ...state, lastSeq: event.seq }

  if (isEventType(event, 'session/meta')) {
    return { ...next, meta: event.data }
  }

  if (isEventType(event, 'user/message')) {
    return {
      ...next,
      messages: [...state.messages, { role: 'user', eventSeq: event.seq, text: event.data.text }],
    }
  }

  if (isEventType(event, 'assistant/frame')) {
    return {
      ...next,
      messages: [
        ...state.messages,
        { role: 'assistant', eventSeq: event.seq, blocks: event.data.blocks },
      ],
    }
  }

  if (isEventType(event, 'tool/call')) {
    return {
      ...next,
      messages: [
        ...state.messages,
        {
          role: 'tool-call',
          eventSeq: event.seq,
          callId: event.data.callId,
          name: event.data.name,
          args: event.data.args,
        },
      ],
    }
  }

  if (isEventType(event, 'tool/result')) {
    return {
      ...next,
      messages: [
        ...state.messages,
        {
          role: 'tool-result',
          eventSeq: event.seq,
          callId: event.data.callId,
          blocks: event.data.blocks,
          isError: event.data.isError,
          code: event.data.code,
          durationMs: event.data.durationMs,
        },
      ],
    }
  }

  if (isEventType(event, 'turn/start')) {
    return { ...next, openTurn: event.data.turn }
  }

  if (isEventType(event, 'turn/end')) {
    return { ...next, openTurn: null }
  }

  if (isEventType(event, 'step/start')) {
    return { ...next, lastStep: event.data.step }
  }

  if (isEventType(event, 'sandbox/mode')) {
    return { ...next, sandboxMode: event.data.mode }
  }

  if (isEventType(event, 'model/change')) {
    return { ...next, model: event.data.model }
  }

  if (isEventType(event, 'todo/update')) {
    return { ...next, todos: event.data.items }
  }

  // ---- 审批事件：只改控制面，不改模型可见的消息序列 ------------------------
  if (isEventType(event, 'approval/request')) {
    return {
      ...next,
      approvals: {
        ...state.approvals,
        [event.data.requestId]: {
          requestId: event.data.requestId,
          target: event.data.target,
          args: event.data.args,
          decision: null,
          scope: null,
        } satisfies ApprovalView,
      },
    }
  }

  if (isEventType(event, 'approval/decision')) {
    const existing = state.approvals[event.data.requestId]
    if (existing === undefined) return next
    return {
      ...next,
      approvals: {
        ...state.approvals,
        [event.data.requestId]: {
          ...existing,
          decision: event.data.decision,
          scope: event.data.scope,
        },
      },
    }
  }

  // ---- 压缩：用一条摘要消息替换被压缩的消息区间；原始事件永远留在日志里 ----
  if (isEventType(event, 'compaction')) {
    const { fromSeq, toSeq } = event.data
    if (fromSeq > toSeq) return next
    const isCovered = (message: Message): boolean =>
      message.role !== 'compaction' &&
      message.eventSeq >= fromSeq &&
      message.eventSeq <= toSeq
    const firstIndex = state.messages.findIndex((message) => isCovered(message))
    if (firstIndex === -1) return next

    const remaining = state.messages.filter((message) => !isCovered(message))
    const keptBefore = state.messages
      .slice(0, firstIndex)
      .filter((message) => !isCovered(message)).length
    const summary: Message = {
      role: 'compaction',
      eventSeq: event.seq,
      fromSeq,
      toSeq,
      summary: event.data.summary,
    }
    return {
      ...next,
      messages: [...remaining.slice(0, keptBefore), summary, ...remaining.slice(keptBefore)],
    }
  }

  // ---- 任务事件：只改任务账本，不改模型可见的消息序列 ----------------------
  if (isEventType(event, 'task/create')) {
    const data = event.data
    return {
      ...next,
      tasks: {
        ...state.tasks,
        [data.taskId]: {
          taskId: data.taskId,
          goal: data.goal,
          writeSet: data.writeSet,
          acceptance: data.acceptance,
          baseCommit: data.baseCommit,
          status: 'QUEUED',
          childSessionId: null,
          worktree: null,
          result: null,
          verdict: null,
          applied: false,
          reason: null,
        } satisfies TaskView,
      },
    }
  }

  if (isEventType(event, 'task/dispatch')) {
    const task = state.tasks[event.data.taskId]
    if (task === undefined) return next
    return {
      ...next,
      tasks: {
        ...state.tasks,
        [task.taskId]: {
          ...task,
          status: 'RUNNING',
          childSessionId: event.data.childSessionId,
          worktree: event.data.worktree,
        },
      },
    }
  }

  if (isEventType(event, 'task/result')) {
    const task = state.tasks[event.data.taskId]
    if (task === undefined) return next
    return {
      ...next,
      tasks: {
        ...state.tasks,
        [task.taskId]: { ...task, status: 'RETURNED', result: event.data },
      },
    }
  }

  if (isEventType(event, 'task/verdict')) {
    const task = state.tasks[event.data.taskId]
    if (task === undefined) return next
    const status: TaskStatus =
      event.data.verdict === 'PASS'
        ? 'ACCEPTED'
        : event.data.verdict === 'STALE'
          ? 'STALE'
          : event.data.verdict === 'NEED_HUMAN'
            ? 'NEED_HUMAN'
            : 'FAILED'
    return {
      ...next,
      tasks: { ...state.tasks, [task.taskId]: { ...task, status, verdict: event.data } },
    }
  }

  if (isEventType(event, 'task/apply')) {
    const task = state.tasks[event.data.taskId]
    if (task === undefined) return next
    return {
      ...next,
      tasks: {
        ...state.tasks,
        [task.taskId]: {
          ...task,
          applied: event.data.applied,
          status: event.data.applied ? 'APPLIED' : 'FAILED',
        },
      },
    }
  }

  if (isEventType(event, 'task/close')) {
    const task = state.tasks[event.data.taskId]
    if (task === undefined) return next
    return {
      ...next,
      tasks: {
        ...state.tasks,
        [task.taskId]: { ...task, status: event.data.status, reason: event.data.reason },
      },
    }
  }

  // approval/*、step/end、turn/end(已处理) 等只影响 UI，不影响消息序列。

  return next
}

/** 全量重放。等价于增量地一次次 applyEvent。 */
export function fold(events: Iterable<RawEvent>): SessionState {
  let state = INITIAL_STATE
  for (const event of events) {
    state = applyEvent(state, event)
  }
  return state
}

/** 这次该发给模型什么。只依赖日志，不依赖任何内存状态。 */
export function deriveMessages(events: readonly RawEvent[]): readonly Message[] {
  return fold(events).messages
}
