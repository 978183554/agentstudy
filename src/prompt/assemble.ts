/**
 * 会话历史 → 要送给模型的消息序列。
 *
 * 这一步是"事件溯源"落到模型上的地方：模型看到什么，**完全由日志算出来**，
 * 而不是由内存里某个平行数组决定（见 AGENTS.md 硬约束 3）。
 *
 * 几个要处理的细节：
 *
 * 1. **工具结果靠 callId 挂回对应的调用**。配不上对的结果宁可不发 ——
 *    有些服务端见到"孤儿工具结果"会直接回 400，那会让会话卡在一个谁都修不好的状态上。
 * 2. **思考内容要回传**。多轮对话里不带回去，模型就丢了自己上一轮的推理。
 * 3. **空内容的助手消息要跳过**。日志里有"只调了工具、没说正文"的回复，
 *    协议对空 content 的助手消息容忍度不一，跳过最安全。
 */

import type { ModelMessage } from '../llm/types.ts'
import type { SessionMessage } from '../session/projection.ts'

/** 把会话历史翻成模型消息。这里**不拼系统提示** —— 那是调用方的事。 */
export function toModelMessages(messages: readonly SessionMessage[]): ModelMessage[] {
  const out: ModelMessage[] = []
  const knownCallIds = new Set<string>()

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message === undefined) continue

    if (message.role === 'user') {
      out.push({ role: 'user', content: message.text })
      continue
    }

    if (message.role === 'assistant') {
      const text = textOf(message.blocks)
      const reasoning = thinkingOf(message.blocks)
      if (text.length === 0 && reasoning.length === 0) continue
      out.push({
        role: 'assistant',
        content: text,
        ...(reasoning.length > 0 ? { reasoning } : {}),
      })
      continue
    }

    if (message.role === 'tool-call') {
      // 一次回复里点了几个工具，在协议里是**一条**助手消息带多个 tool_calls，
      // 不是一个调用一条消息。所以把同属一条事件的连续调用收在一起。
      const calls: {
        id: string
        name: string
        args: unknown
        rawArgs: string
      }[] = []
      while (i < messages.length) {
        const next = messages[i]
        if (next === undefined || next.role !== 'tool-call' || next.eventSeq !== message.eventSeq) {
          break
        }
        knownCallIds.add(next.callId)
        calls.push({
          id: next.callId,
          name: next.name,
          args: next.args,
          rawArgs: typeof next.args === 'string' ? next.args : JSON.stringify(next.args ?? {}),
        })
        i += 1
      }
      i -= 1 // 上面多走了一步，退回来
      if (calls.length > 0) out.push({ role: 'assistant', content: '', toolCalls: calls })
      continue
    }

    if (message.role === 'compaction') {
      out.push({
        role: 'system',
        content: `【较早对话的摘要（覆盖事件 #${message.fromSeq}–#${message.toSeq}）】\n${message.summary}`,
      })
      continue
    }

    // 工具结果：找不到对应调用的就丢掉，别让协议层面出现孤儿
    if (!knownCallIds.has(message.callId)) continue
    const text = textOf(message.blocks)
    out.push({
      role: 'tool',
      content: message.isError ? `（这次调用失败了）\n${text}` : text,
      toolCallId: message.callId,
    })
  }

  return out
}

/**
 * 组装一次完整的请求。
 *
 * 顺序是刻意的：**常量系统提示在最前**，易变的那条"现在是什么情况"紧跟其后（作为第二条
 * system 消息），然后是历史。这样前缀缓存能命中的部分尽量长 ——
 * 变的只有中间那一条和它之后的对话。DeepSeek 明确支持历史里追加 system 消息。
 */
export function assembleRequest(input: {
  readonly systemPrompt: string
  readonly context: string
  readonly messages: readonly SessionMessage[]
}): ModelMessage[] {
  return [
    { role: 'system', content: input.systemPrompt },
    { role: 'system', content: input.context },
    ...toModelMessages(input.messages),
  ]
}

function textOf(blocks: readonly { kind: string; text: string }[]): string {
  return blocks
    .filter((block) => block.kind === 'text')
    .map((block) => block.text)
    .join('')
}

function thinkingOf(blocks: readonly { kind: string; text: string }[]): string {
  return blocks
    .filter((block) => block.kind === 'thinking')
    .map((block) => block.text)
    .join('')
}
