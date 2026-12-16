/**
 * 追加式压缩（M2）。
 *
 * 规则来自 AGENTS.md 硬约束 4：
 *   - 压缩**只能追加**一个 `compaction` 事件，永远不删除或改写历史；
 *   - 投影（projection.ts）看到 compaction 时用一条摘要消息替换被覆盖的消息区间；
 *   - 原文仍在日志里，模型需要细节时可以用 `read_history` 按区间展开（O5）。
 *
 * 什么时候压：估算 token 超过阈值（默认读环境变量 AGENT_COMPACT_TOKENS）时。
 * 压哪里：保留最近若干条消息，把更早的整段（以用户消息为边界，不切碎工具调用对）交给模型摘要。
 */

import { streamChat } from '../llm/deepseek.ts'
import type { ModelRequest } from '../llm/types.ts'
import type { SessionLog } from '../session/log.ts'
import type { ContentBlock, Seq } from '../session/types.ts'
import type { Message } from '../session/projection.ts'

export const DEFAULT_COMPACT_THRESHOLD_TOKENS = 60_000
/** 保留最近多少条消息不动 */
const KEEP_RECENT_MESSAGES = 14
/** 至少要有这么多条较早消息才值得压缩 */
const MIN_COMPACT_MESSAGES = 4
const SUMMARY_MAX_TOKENS = 1200
/** 摘要器输入上限（字符）；超出的部分截掉并在末尾说明 */
const MAX_TRANSCRIPT_CHARS = 100_000

const SUMMARY_PROMPT = `你是对话摘要器。把下面这段较早的对话压缩成一段中文摘要，供之后的对话继续参考。
要求：
- 保留用户的目标与已确认的决定、关键文件与代码改动、工具执行得到的关键事实、尚未解决的问题。
- 不要编造，不要添加原对话中没有的信息，不要写建议或计划。
- 只输出摘要正文，不要加标题、不要加 Markdown 代码块。`

export interface CompactOptions {
  readonly log: SessionLog
  readonly model: string
  readonly apiKey: string
  readonly signal: AbortSignal
  /** 阈值（测试或配置用）；缺省读环境变量 / 默认值 */
  readonly thresholdTokens?: number
  /** 测试接缝：替换模型摘要调用 */
  readonly summarize?: (transcript: string, signal: AbortSignal) => Promise<string>
}

export interface CompactionPlan {
  readonly fromSeq: Seq
  readonly toSeq: Seq
  readonly prefix: readonly Message[]
  readonly keep: readonly Message[]
}

/**
 * 估算一组消息的 token 数。
 *
 * 混合中英文的保守近似：按字符数 ÷ 3 估算（一个中文字约 1 token，英文约 4 字符 1 token）。
 * 这不是精确计数，只用于判断「是不是已经该压缩了」。
 */
export function estimateTokens(messages: readonly Message[]): number {
  let chars = 0
  for (const message of messages) {
    chars += messageChars(message)
  }
  return Math.ceil(chars / 3)
}

function messageChars(message: Message): number {
  switch (message.role) {
    case 'user':
      return message.text.length
    case 'assistant':
      return blocksChars(message.blocks)
    case 'tool-call':
      return safeJson(message.args).length + message.name.length
    case 'tool-result':
      return blocksChars(message.blocks)
    case 'compaction':
      return message.summary.length
  }
}

/**
 * 选出要压缩的前缀。
 *
 * 边界规则：尽量保留最近 KEEP_RECENT_MESSAGES 条，但切点必须落在**用户消息**之前，
 * 这样不会把某一次工具调用和它的结果切开（切开会让协议层面的工具历史残缺）。
 */
export function planCompaction(
  messages: readonly Message[],
  keepRecent: number = KEEP_RECENT_MESSAGES,
): CompactionPlan | null {
  if (messages.length < MIN_COMPACT_MESSAGES + 2) return null

  // 「摘要不压摘要」：已有的压缩摘要固定在窗口头部，只压缩它之后的新内容。
  let start = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'compaction') {
      start = i + 1
      break
    }
  }
  const tail = messages.slice(start)
  if (tail.length < MIN_COMPACT_MESSAGES + 1) return null

  let split = Math.max(0, tail.length - keepRecent)
  while (split < tail.length && tail[split]?.role !== 'user') split += 1

  if (split >= tail.length) {
    // 最近窗口里没有用户消息：退回到最后一个用户消息边界（可能保留得比 keepRecent 多）
    let lastUser = -1
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      if (tail[i]?.role === 'user') {
        lastUser = i
        break
      }
    }
    split = lastUser
  }

  if (split < MIN_COMPACT_MESSAGES) return null
  const first = tail[0]
  const last = tail[split - 1]
  if (first === undefined || last === undefined) return null

  return {
    fromSeq: first.eventSeq,
    toSeq: last.eventSeq,
    prefix: tail.slice(0, split),
    keep: [...messages.slice(0, start), ...tail.slice(split)],
  }
}

/**
 * 需要的话追加一条 compaction 事件。返回是否真的压缩了。
 * **不抛异常**：压缩失败（网络、模型报错）只是一次优化失败，不该阻断本轮对话。
 */
export async function maybeCompact(options: CompactOptions): Promise<boolean> {
  const messages = options.log.state.messages
  const threshold = options.thresholdTokens ?? readThreshold()
  if (estimateTokens(messages) <= threshold) return false

  const plan = planCompaction(messages)
  if (plan === null) return false

  let transcript = plan.prefix.map(renderMessage).join('\n\n')
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    transcript = `${transcript.slice(0, MAX_TRANSCRIPT_CHARS)}\n…（后续内容因为过长被截掉）`
  }

  let summary: string
  try {
    summary =
      options.summarize === undefined
        ? await summarizeWithModel(options.model, options.apiKey, transcript, options.signal)
        : await options.summarize(transcript, options.signal)
  } catch {
    return false
  }
  const trimmed = summary.trim()
  if (trimmed.length === 0) return false

  options.log.append('compaction', {
    fromSeq: plan.fromSeq,
    toSeq: plan.toSeq,
    summary: trimmed,
  })
  return true
}

function readThreshold(): number {
  const raw = process.env['AGENT_COMPACT_TOKENS']
  if (raw === undefined) return DEFAULT_COMPACT_THRESHOLD_TOKENS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_COMPACT_THRESHOLD_TOKENS
}

async function summarizeWithModel(
  model: string,
  apiKey: string,
  transcript: string,
  signal: AbortSignal,
): Promise<string> {
  const request: ModelRequest = {
    model,
    messages: [
      { role: 'system', content: SUMMARY_PROMPT },
      { role: 'user', content: transcript },
    ],
    tools: [],
    maxTokens: SUMMARY_MAX_TOKENS,
    thinking: false,
  }
  let summary = ''
  for await (const event of streamChat(request, { apiKey, signal })) {
    if (event.kind === 'text') summary += event.text
    if (event.kind === 'done') break
  }
  return summary
}

function renderMessage(message: Message): string {
  switch (message.role) {
    case 'user':
      return `用户：${message.text.slice(0, 4000)}`
    case 'assistant':
      return `助手：${blocksText(message.blocks).slice(0, 4000)}`
    case 'tool-call':
      return `[调用工具 ${message.name}] ${safeJson(message.args).slice(0, 800)}`
    case 'tool-result':
      return `[工具结果${message.isError ? '（失败）' : ''}] ${blocksText(message.blocks).slice(0, 2000)}`
    case 'compaction':
      return `[更早的摘要] ${message.summary}`
  }
}

function blocksText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block) => block.kind === 'text')
    .map((block) => block.text)
    .join('')
}

function blocksChars(blocks: readonly ContentBlock[]): number {
  let total = 0
  for (const block of blocks) total += block.text.length
  return total
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}
