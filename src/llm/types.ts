/**
 * 模型接入层对外的词汇表 —— "我们问什么"和"模型答什么"。
 *
 * 刻意和具体厂商解耦：这一层不认识 DeepSeek，只认识"消息、工具、流式增量"。
 * 换一家厂商要动的是 adapter，不是这里，也不是上层。
 *
 * 三条来自实测的约定（对着真实端点验过，不是照文档猜的）：
 *   - 思考内容走**单独一个字段**，和正文分开。界面要能给思考折叠起来。
 *   - 工具调用的参数是**一段段片下来的字符串**，要按 index 自己拼回完整 JSON。
 *   - 结束原因会告诉你"说完了"还是"我要调工具"，这两种要分开处理。
 */

import type { TokenUsage } from '../session/types.ts'

/** 角色。工具结果在协议里是独立一种角色，不是"用户说的话"。 */
export type ModelRole = 'system' | 'user' | 'assistant' | 'tool'

export interface ModelMessage {
  readonly role: ModelRole
  readonly content: string
  /** 只对 assistant 有意义：这条回复当时的思考内容 */
  readonly reasoning?: string
  /** 只对 assistant 有意义：它要求调用的工具 */
  readonly toolCalls?: readonly ModelToolCall[]
  /** 只对 tool 有意义：这是回给哪一次调用的结果 */
  readonly toolCallId?: string
}

export interface ModelToolCall {
  readonly id: string
  readonly name: string
  /** 已经解析好的参数。模型给的是 JSON 字符串，解析失败时这里是 null 并带上原文。 */
  readonly args: unknown
  readonly rawArgs: string
}

/** 要暴露给模型的工具。参数用 JSON Schema 描述。 */
export interface ModelToolSpec {
  readonly name: string
  readonly description: string
  /** JSON Schema。strict 模式下必须写全 required 且不许有额外字段。 */
  readonly parameters: Record<string, unknown>
}

export interface ModelRequest {
  readonly model: string
  readonly messages: readonly ModelMessage[]
  readonly tools: readonly ModelToolSpec[]
  readonly maxTokens?: number
  /** 开关思考模式；开启后思考内容会作为 thinking 增量吐出来 */
  readonly thinking?: boolean
  /** 思考用多大力气。取值随模型而定，从 /models 拿到的 supported_levels 里挑。 */
  readonly reasoningEffort?: string
}

/**
 * 流式增量。上层拿它做两件事：往界面推、拼成一个"定稿"。
 *
 * `done` 是**唯一的结束信号**，一定会在最后发出一次（无论是正常说完、要调工具、还是被中止）。
 * 上层不该靠"流断了"来判断结束 —— 那分不清是模型说完了还是网络断了。
 */
export type ModelStreamEvent =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'thinking'; readonly text: string }
  | { readonly kind: 'tool-call'; readonly call: ModelToolCall }
  | {
      readonly kind: 'done'
      /** stop = 说完了；tool_calls = 要调工具；length = 顶到输出上限了 */
      readonly reason: 'stop' | 'tool_calls' | 'length' | 'aborted'
      readonly usage?: TokenUsage
    }

/**
 * 模型调用失败。
 *
 * `code` 是给程序看的，`retryable` 是给上层决定"要不要再试一次"用的 ——
 * 429 和超时值得重试，401 和 400 重试一万次也是同样的结果。
 */
export class ModelError extends Error {
  readonly code: 'unauthorized' | 'rate-limited' | 'timeout' | 'bad-request' | 'server' | 'network' | 'aborted'
  readonly retryable: boolean
  readonly status: number | null

  constructor(
    code: ModelError['code'],
    message: string,
    options: { status?: number | null; retryable?: boolean } = {},
  ) {
    super(message)
    this.name = 'ModelError'
    this.code = code
    this.status = options.status ?? null
    this.retryable = options.retryable ?? (code === 'rate-limited' || code === 'timeout' || code === 'server' || code === 'network')
  }
}
