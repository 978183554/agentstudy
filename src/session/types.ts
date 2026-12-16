/**
 * 记忆层的词汇表 —— 会话里"能发生哪些事"的唯一权威定义。
 *
 * 两条设计原则（见 AGENTS.md 硬约束 3、4）：
 *
 * 1. 事件只描述「发生了什么」，不描述「现在是什么样」。
 *    `user/message` 是事件；「当前有 3 条消息」不是 —— 那是算出来的。
 *
 * 2. 这里的类型是**格式**，格式是最贵的改动。所以：
 *    - 信封里预留了 `ignorable`，让以后的版本能安全跳过本版本不认识的事件
 *    - `compaction` 现在就占位（M2 才实现），因为压缩一旦开始产生事件，
 *      再改它的形状就是破坏性变更
 */

export type SessionId = string

/** 事件的单调序号，从 1 开始，每会话独立 */
export type Seq = number

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** 消息里能出现的内容块。S2 只需要最常见的两种，S3 再加图片等 */
export type ContentBlock =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'thinking'; readonly text: string }

// ---------------------------------------------------------------------------
// 各类事件的负载
// ---------------------------------------------------------------------------

/** 每个会话文件的第一行。会话列表就是从它读出来的，不另建索引文件。 */
export interface SessionMetaData {
  readonly sessionId: SessionId
  readonly title: string
  readonly createdAt: number
  readonly workspace: string
}

export interface UserMessageData {
  readonly text: string
  /** send = 正常发问；steer = 干活途中插话纠偏；followup = 等这轮完了再说 */
  readonly mode?: 'send' | 'steer' | 'followup'
}

/** 一次「提交后」的助手输出。流式 token 不进日志，见 SPEC.md。 */
export interface AssistantFrameData {
  readonly blocks: readonly ContentBlock[]
}

export interface ToolCallData {
  readonly callId: string
  readonly name: string
  readonly args: unknown
}

export interface ToolResultData {
  readonly callId: string
  readonly blocks: readonly ContentBlock[]
  /**
   * 命令"跑了但失败"（非零退出）**不算** isError —— 那是有效信息，要喂回模型。
   * isError 表示的是**工具本身没干成**：参数非法、越界被拒、进程起不来、超时。
   */
  readonly isError: boolean
  /**
   * 稳定的机器可读错误码（成功时为 null）。
   *
   * 为什么要单独一个字段而不是只写在文本里：错误码是给程序看的 ——
   * 界面按它分类配色、将来的自愈逻辑按它决定怎么补救，而文本是给模型看的。
   * 两者混在一起，任何一方想改措辞都会连带影响另一方。
   */
  readonly code: string | null
  /** 这一次调用花了多久。用来发现"哪个工具在拖" */
  readonly durationMs: number
}

export interface TurnStartData {
  readonly turn: number
}

export interface TurnEndData {
  readonly turn: number
  readonly reason: string
}

export interface StepStartData {
  readonly step: number
}

export interface StepEndData {
  readonly step: number
}

export interface SandboxModeData {
  readonly mode: SandboxMode
}

/**
 * 换模型。
 *
 * 记成事件而不是只存在设置里，是因为「这句话是哪个模型答的」是会话历史的一部分：
 * 中途换了模型，事后必须能看出分界在哪。事件一旦写下就是永久记录，
 * 而设置里的那个只是「新建会话时的默认值」。
 */
export interface ModelChangeData {
  readonly model: string
  /** 换模型的人：用户在界面上选的，还是启动参数给的默认值 */
  readonly by: 'user' | 'default'
}

export interface ApprovalRequestData {
  readonly requestId: string
  /** 人类可读的「要对什么做决定」，例如 "run_command: npm test" */
  readonly target: string
  readonly args: unknown
}

export interface ApprovalDecisionData {
  readonly requestId: string
  readonly decision: 'allow' | 'deny'
  readonly scope: 'once' | 'session'
}

/** M2 才实现。类型现在占位，是为了让格式先稳定下来。 */
export interface CompactionData {
  readonly fromSeq: Seq
  readonly toSeq: Seq
  readonly summary: string
}

// ---------------------------------------------------------------------------
// 多 Agent 编排（ORCHESTRATION-DESIGN.md）的任务事件
//
// 任务账本不是第二份数据库：它也是这些事件在会话日志里的投影。
// 事件只描述「任务发生了什么」，当前状态由 projection.ts 算出来。
// ---------------------------------------------------------------------------

/** 任务状态机的取值。终态：DONE / FAILED / STALE / NEED_HUMAN / CANCELLED / UNKNOWN */
export type TaskStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'RETURNED'
  | 'ACCEPTED'
  | 'APPLIED'
  | 'DONE'
  | 'FAILED'
  | 'STALE'
  | 'NEED_HUMAN'
  | 'CANCELLED'
  | 'UNKNOWN'

export interface TaskAcceptanceData {
  readonly command: string
  readonly expectExit: number
}

export interface TaskCreateData {
  readonly taskId: string
  readonly goal: string
  /** 允许改动的文件（相对工作区、以 / 分隔） */
  readonly writeSet: readonly string[]
  readonly acceptance: TaskAcceptanceData | null
  readonly baseCommit: string | null
}

export interface TaskDispatchData {
  readonly taskId: string
  readonly childSessionId: string
  readonly worktree: string
}

export type AgentEvidenceData =
  | { readonly kind: 'command'; readonly command: string; readonly exitCode?: number; readonly output?: string }
  | { readonly kind: 'file'; readonly path: string; readonly line?: number }
  | { readonly kind: 'text'; readonly text: string }

export interface AgentAssumptionData {
  readonly path: string
}

export interface AgentResultData {
  readonly taskId: string
  readonly status: 'DONE' | 'FAILED'
  readonly conclusion: string
  readonly evidence: readonly AgentEvidenceData[]
  readonly patch: string
  readonly assumptions: readonly AgentAssumptionData[]
}

export interface VerdictCheckData {
  readonly name: string
  readonly result: 'PASS' | 'FAIL' | 'SKIP'
  readonly detail: string
}

export type VerdictKind = 'PASS' | 'FAIL' | 'STALE' | 'NEED_HUMAN'

export interface VerdictData {
  readonly taskId: string
  readonly verdict: VerdictKind
  readonly checks: readonly VerdictCheckData[]
  readonly reasons: readonly string[]
}

export interface TaskApplyData {
  readonly taskId: string
  readonly applied: boolean
  readonly detail: string
}

export interface TaskCloseData {
  readonly taskId: string
  readonly status: TaskStatus
  readonly reason: string
}

/** 主控给用户看的待办清单（M2 的 todo）。控制面数据，不进模型上下文。 */
export interface TodoItemData {
  readonly text: string
  readonly status: 'pending' | 'in_progress' | 'done'
}

export interface TodoUpdateData {
  readonly items: readonly TodoItemData[]
}

// ---------------------------------------------------------------------------
// 事件类型表
// ---------------------------------------------------------------------------

export interface EventDataMap {
  'session/meta': SessionMetaData
  'user/message': UserMessageData
  'assistant/frame': AssistantFrameData
  'tool/call': ToolCallData
  'tool/result': ToolResultData
  'turn/start': TurnStartData
  'turn/end': TurnEndData
  'step/start': StepStartData
  'step/end': StepEndData
  'sandbox/mode': SandboxModeData
  'model/change': ModelChangeData
  'approval/request': ApprovalRequestData
  'approval/decision': ApprovalDecisionData
  compaction: CompactionData
  'task/create': TaskCreateData
  'task/dispatch': TaskDispatchData
  'task/result': AgentResultData
  'task/verdict': VerdictData
  'task/apply': TaskApplyData
  'task/close': TaskCloseData
  'todo/update': TodoUpdateData
}

export type SessionEventType = keyof EventDataMap

/**
 * 运行期的类型索引。
 *
 * `Record<SessionEventType, true>` 是刻意的：少写一个键或多写一个键都会编译报错，
 * 于是「EventDataMap 的键」和「运行期认识的类型」永远不会漂移。
 */
const EVENT_TYPE_INDEX: Record<SessionEventType, true> = {
  'session/meta': true,
  'user/message': true,
  'assistant/frame': true,
  'tool/call': true,
  'tool/result': true,
  'turn/start': true,
  'turn/end': true,
  'step/start': true,
  'step/end': true,
  'sandbox/mode': true,
  'model/change': true,
  'approval/request': true,
  'approval/decision': true,
  compaction: true,
  'task/create': true,
  'task/dispatch': true,
  'task/result': true,
  'task/verdict': true,
  'task/apply': true,
  'task/close': true,
  'todo/update': true,
}

export const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set(Object.keys(EVENT_TYPE_INDEX))

// ---------------------------------------------------------------------------
// 信封
// ---------------------------------------------------------------------------

/**
 * 从磁盘读回来的原始事件。
 *
 * 比 `SessionEvent` 宽松：`type` 是普通字符串，`data` 是 unknown。
 * 这是刻意的 —— 读取路径必须能表示「本版本不认识但可以跳过」的事件，
 * 并且把它**原样留在日志里**（丢掉会让 seq 断号，那比不认识更危险）。
 */
export interface RawEvent {
  readonly seq: Seq
  readonly ts: number
  readonly type: string
  readonly data: unknown
  /** 本版本不认识这条事件时，是否允许安全跳过。缺省即不允许，读取路径会拒绝加载。 */
  readonly ignorable?: true
}

/** 写入路径用的严格类型：`type` 与 `data` 一一对应 */
export type SessionEvent = {
  [K in SessionEventType]: RawEvent & { readonly type: K; readonly data: EventDataMap[K] }
}[SessionEventType]

// ---------------------------------------------------------------------------
// 实时事件（**不进日志**）
// ---------------------------------------------------------------------------

/**
 * 只在"正在发生"时存在的推送：模型一个字一个字吐出来的东西。
 *
 * 为什么不写进日志（见 SPEC.md 与 AGENTS.md 硬约束 3/4）：
 *
 * 1. 流式 token 是**过程**不是**结果**。写进去会让日志里塞满成千上万条碎片，
 *    而它们对"回放这个会话"没有任何价值 —— 回放要的是定稿那一份。
 * 2. 一旦写进日志，压缩、分叉、审计全都要为这些碎片额外操心，纯属自找麻烦。
 * 3. 断线重连不需要补发它们：连接断开那一刻的中间态不值得恢复，定稿会再来一条。
 *
 * 关键约定：这个的形状**和 `RawEvent` 不一样** —— 它用 `kind` 而不是 `type`，`seq` 是实时流的
 * 独立序号。这样"实时事件"和"日志事件"在类型上就不可能被搞混，
 * 也就不存在"哪天不小心把流式碎片写进日记"这种事。
 */
export interface LiveEventBase {
  /** 实时流的单调序号。**和日志的 seq 是两套编号，不要互相比较。** */
  readonly seq: number
  readonly ts: number
}

export type LiveEvent =
  | (LiveEventBase & { readonly kind: 'turn/start'; readonly turn: number; readonly model: string })
  | (LiveEventBase & {
      readonly kind: 'turn/delta'
      /** 正文增量 */
      readonly text?: string
      /** 思考增量 */
      readonly thinking?: string
    })
  | (LiveEventBase & {
      readonly kind: 'turn/end'
      readonly turn: number
      readonly reason: string
      readonly usage?: TokenUsage
    })
  | (LiveEventBase & {
      readonly kind: 'turn/error'
      readonly message: string
      /** 429 / 超时 / 鉴权失败 …… 让界面能说清是哪种，而不是笼统报错 */
      readonly code: string
    })
  | (LiveEventBase & { readonly kind: 'tool/start'; readonly callId: string; readonly name: string })
  | (LiveEventBase & {
      readonly kind: 'tool/end'
      readonly callId: string
      readonly name: string
      readonly isError: boolean
      readonly durationMs: number
    })

/** 一次模型调用的用量。带缓存命中数，因为前缀缓存命中与否差一个数量级的价格。 */
export interface TokenUsage {
  readonly promptTokens: number
  readonly completionTokens: number
  readonly totalTokens: number
  readonly cacheHitTokens: number
  readonly cacheMissTokens: number
  readonly reasoningTokens: number
}

/**
 * 类型守卫：把 RawEvent 收窄成某个已知事件。
 *
 * 用它而不是 `as`，是为了让 `applyEvent` 在编译期就能保证
 * 「读到的 data 形状」和「用到的字段」是对得上的。
 */
export function isEventType<K extends SessionEventType>(
  event: RawEvent,
  type: K,
): event is RawEvent & { readonly type: K; readonly data: EventDataMap[K] } {
  return event.type === type
}
