/**
 * 工具层的公共契约 —— 三个工具、一个注册表、一套错误码。
 *
 * 三条来自 AGENTS.md 的硬性约束落在这里：
 *
 * 1. **编译期静态，没有插件加载器、没有运行期注册发现**（硬约束 1）。
 *    加一个工具 = 改这个文件里的一个数组。
 * 2. **工具返回规范化数据，渲染是纯函数**（硬约束 7）。这里只有数据，一行 JSX 都没有。
 * 3. **一个 turn 一个取消信号**（硬约束 8）。每个工具都收到 `signal`，必须转发给子进程。
 *
 * 还有一条设计上的铁律：**工具永远不向外抛异常**。
 * 所有失败都包成一个带稳定错误码的结果 —— 参数非法、越界被拒、命令起不来、超时，
 * 全都变成"喂回模型的信息"（SPEC.md 第 7 节第 6 条）。
 * 抛异常意味着会话崩掉，而崩掉的会话不会自己好。
 */

import type { ModelToolSpec } from '../llm/types.ts'

/**
 * 稳定错误码。
 *
 * 为什么坚持用常量而不是随手写字符串：这些码是**给程序看的**——
 * 界面按它分类、将来的自愈逻辑按它决定怎么补救、验收脚本按它断言。
 * 随手写的字符串会悄悄漂移，而漂移之后没有任何东西会报错。
 */
export const TOOL_ERROR = {
  // 入参问题
  PATH_INVALID: 'PATH_INVALID',
  ARGS_INVALID: 'ARGS_INVALID',

  // 边界与权限
  PATH_OUTSIDE_WORKSPACE: 'PATH_OUTSIDE_WORKSPACE',
  PATH_READ_ONLY: 'PATH_READ_ONLY',
  PATH_SYMLINK_ESCAPE: 'PATH_SYMLINK_ESCAPE',

  // 读
  FILE_NOT_FOUND: 'FILE_NOT_FOUND',
  IS_DIRECTORY: 'IS_DIRECTORY',
  NOT_TEXT: 'NOT_TEXT',
  OFFSET_OUT_OF_RANGE: 'OFFSET_OUT_OF_RANGE',
  READ_FAILED: 'READ_FAILED',

  // 改
  EDIT_NOT_FOUND: 'EDIT_NOT_FOUND',
  AMBIGUOUS_EDIT: 'AMBIGUOUS_EDIT',
  EDIT_NOOP: 'EDIT_NOOP',
  WRITE_FAILED: 'WRITE_FAILED',
  WRITE_BUSY: 'WRITE_BUSY',

  // 跑
  COMMAND_FAILED: 'COMMAND_FAILED',
  COMMAND_TIMEOUT: 'COMMAND_TIMEOUT',
  COMMAND_ABORTED: 'COMMAND_ABORTED',

  // 兜底
  TOOL_UNKNOWN: 'TOOL_UNKNOWN',
  TOOL_INTERNAL: 'TOOL_INTERNAL',

  // 编排
  ORCHESTRATOR_UNAVAILABLE: 'ORCHESTRATOR_UNAVAILABLE',
  TASK_CONFLICT: 'TASK_CONFLICT',
  TASK_FAILED: 'TASK_FAILED',
  TASK_NOT_FOUND: 'TASK_NOT_FOUND',

  // 审批与历史展开
  APPROVAL_DENIED: 'APPROVAL_DENIED',
  HISTORY_UNAVAILABLE: 'HISTORY_UNAVAILABLE',
  TODO_UNAVAILABLE: 'TODO_UNAVAILABLE',
} as const

export type ToolErrorCode = (typeof TOOL_ERROR)[keyof typeof TOOL_ERROR]

export interface ToolResult {
  /** 给模型看的文本。失败时也必须是有用的：为什么失败 + 怎么办 */
  readonly text: string
  /**
   * **工具本身没干成**才为 true。注意"命令跑了但退出码非零"**不算** ——
   * 那是有效信息，模型需要看到它才能继续修。
   */
  readonly isError: boolean
  /** 成功时为 null */
  readonly code: ToolErrorCode | null
}

export interface ToolContext {
  /** 边界基准：**当前会话的工作目录**，不是进程 cwd */
  readonly workspace: string
  /** 沙箱/权限模式。null 表示还没设置过，按最保守的只读处理 */
  readonly mode: 'read-only' | 'workspace-write' | 'danger-full-access' | null
  /** 这一轮的取消信号，必须转发到一切异步操作和子进程 */
  readonly signal: AbortSignal
  /** 默认超时（毫秒） */
  readonly defaultTimeoutMs: number
  /** 只有主控会话的 turn 会传：编排类工具通过它派发/等待任务 */
  readonly orchestrator?: OrchestratorApi
  /** 会话历史只读访问（`read_history` 工具用来展开被压缩的原文）；由 turn 层注入 */
  readonly history?: HistoryAccess
  /** 主控的待办清单写入入口；由 turn 层注入（会写成 todo/update 事件） */
  readonly todos?: TodoAccess
  /** 当前调用者的角色。工具注册表据此拦住越权的工具名（模型可能编出一个没给它的工具） */
  readonly audience?: ToolAudience
}

/** 给工具层的最小历史接口：正文渲染仍由编排层（持有日志的一方）负责。 */
export interface HistoryAccess {
  /** 展开事件区间 [fromSeq, toSeq] 的原始内容，按 maxChars 截断 */
  read(fromSeq: number, toSeq: number, maxChars: number): ToolResult
}

export interface TodoItem {
  readonly text: string
  readonly status: 'pending' | 'in_progress' | 'done'
}

export interface TodoAccess {
  replace(items: readonly TodoItem[]): ToolResult
}

/**
 * 编排层暴露给工具层的窄接口。
 *
 * 工具层不认识 SessionStore / turn runner，只通过这个接口把「派任务、等任务、查账本」
 * 交回编排层 —— 依赖方向仍然是工具层 → 编排层（通过注入），而不是反向 import。
 */
export interface OrchestratorApi {
  spawnTask(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>
  waitTasks(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>
  listTasks(): ToolResult
}

/** 工具面向谁：主控（master）还是执行子 Agent（worker） */
export type ToolAudience = 'master' | 'worker'

export interface ToolDefinition {
  /** 给模型的说明（名字、描述、JSON Schema） */
  readonly spec: ModelToolSpec
  /** 是否修改磁盘。只读模式下会被拦下 */
  readonly mutates: boolean
  /** 这个工具对谁可见。缺省表示主控和 worker 都能用 */
  readonly audience?: readonly ToolAudience[]
  /** 执行。**不许抛异常**，失败请返回带 code 的结果 */
  readonly run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>
}

export function ok(text: string): ToolResult {
  return { text, isError: false, code: null }
}

export function fail(code: ToolErrorCode, text: string): ToolResult {
  return { text, isError: true, code }
}

/** 参数取字符串，顺便做非空校验 —— 三个工具都要用，抽出来 */
export function requireString(
  args: Record<string, unknown>,
  key: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  const raw = args[key]
  if (typeof raw !== 'string') {
    return { ok: false, message: `\`${key}\` 必须是字符串（收到 ${describeType(raw)}）。` }
  }
  if (raw.length === 0) {
    return { ok: false, message: `\`${key}\` 不能是空字符串。` }
  }
  return { ok: true, value: raw }
}

/** 参数取可选整数，带范围校验 */
export function optionalInt(
  args: Record<string, unknown>,
  key: string,
  bounds: { readonly min: number; readonly max: number },
): { readonly ok: true; readonly value: number | null } | { readonly ok: false; readonly message: string } {
  const raw = args[key]
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    return { ok: false, message: `\`${key}\` 必须是整数（收到 ${describeType(raw)}）。` }
  }
  if (raw < bounds.min || raw > bounds.max) {
    return {
      ok: false,
      message: `\`${key}\` 必须在 ${bounds.min} 到 ${bounds.max} 之间（收到 ${raw}）。`,
    }
  }
  return { ok: true, value: raw }
}

function describeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** 只读模式判断。null（还没设置过）按只读处理 —— 保守方向 */
export function isReadOnly(mode: ToolContext['mode']): boolean {
  return mode === null || mode === 'read-only'
}
