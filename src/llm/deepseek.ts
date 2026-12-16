/**
 * DeepSeek 适配器：说 OpenAI 兼容协议的那一套，把流式响应翻译成本层的增量。
 *
 * 官方文档：https://api-docs.deepseek.com/api/create-chat-completion
 *
 * 下面这些行为都是**对着真实端点实测**确认过的，不是照文档猜的：
 *
 *   - 第一片 delta 是 `{"role":"assistant"}`，正文和思考都是 null；
 *   - 思考内容走 `reasoning_content`，正文走 `content`，两者分开，可以同时为 null；
 *   - 工具调用的**第一片**才带 `id` 和 `function.name`，参数字符串是空的；
 *     之后的片只有 `index` 和参数字符串的碎片 —— 必须按 index 自己拼；
 *   - 结束的那一片 `content` 是空字符串、带 `finish_reason` 和 `usage`，然后是一个 `[DONE]`；
 *   - `usage` 里带 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`，
 *     前缀缓存命中与否差一个数量级的价格，所以要把它记下来。
 *
 * 一个刻意的做法：**所有字段都当成不可信输入来读**。端点回什么都不该让这个进程崩，
 * 形状不对就跳过那一片（或者报一个说得清的错），而不是 `as` 一下了事。
 */

import type { TokenUsage } from '../session/types.ts'
import { ModelError, type ModelRequest, type ModelStreamEvent, type ModelToolCall } from './types.ts'

export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'

/** 流式请求的整体超时。模型思考久了会慢，但不能无限等。 */
const STREAM_TIMEOUT_MS = 180_000

export interface StreamOptions {
  readonly apiKey: string
  readonly signal: AbortSignal
  readonly baseUrl?: string
  /** 测试用：换掉 fetch */
  readonly fetchImpl?: typeof fetch
}

/** 工具调用在拼装过程中的中间态 */
interface PartialToolCall {
  id: string
  name: string
  args: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  const record = asRecord(raw)
  if (record === null) return undefined
  const prompt = asNumber(record['prompt_tokens']) ?? 0
  const completion = asNumber(record['completion_tokens']) ?? 0
  const total = asNumber(record['total_tokens']) ?? prompt + completion
  const completionDetails = asRecord(record['completion_tokens_details'])
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: total,
    cacheHitTokens: asNumber(record['prompt_cache_hit_tokens']) ?? 0,
    cacheMissTokens: asNumber(record['prompt_cache_miss_tokens']) ?? 0,
    reasoningTokens: asNumber(completionDetails?.['reasoning_tokens']) ?? 0,
  }
}

/** 把我们的消息格式翻成协议要的形状。工具结果在这里是独立一种角色。 */
function toWireMessages(messages: ModelRequest['messages']): Record<string, unknown>[] {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: message.toolCallId ?? '',
        content: message.content,
      }
    }

    if (message.role === 'assistant') {
      const wire: Record<string, unknown> = { role: 'assistant', content: message.content }
      // 思考内容要回传，否则多轮对话里模型会丢掉自己之前的推理
      if (message.reasoning !== undefined && message.reasoning.length > 0) {
        wire['reasoning_content'] = message.reasoning
      }
      if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
        wire['tool_calls'] = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.rawArgs },
        }))
      }
      return wire
    }

    return { role: message.role, content: message.content }
  })
}

function toWireTools(tools: ModelRequest['tools']): Record<string, unknown>[] | undefined {
  if (tools.length === 0) return undefined
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      // strict：让模型保证参数符合 schema。实测 schema 不合法时它不会硬凑，
      // 而是照常正常回答，所以开启它的风险很低。
      strict: true,
      parameters: tool.parameters,
    },
  }))
}

function classifyHttpError(status: number, body: string): ModelError {
  const snippet = body.slice(0, 300)
  if (status === 401 || status === 403) {
    return new ModelError('unauthorized', `API key 被拒绝了（${status}）。检查设置里的 key。${snippet}`, { status })
  }
  if (status === 429) {
    return new ModelError('rate-limited', `被限流了（429）。稍后重试。${snippet}`, { status })
  }
  if (status >= 500) {
    return new ModelError('server', `服务端出错（${status}）。${snippet}`, { status })
  }
  return new ModelError('bad-request', `请求被拒绝（${status}）。${snippet}`, { status })
}

/**
 * 发起一次流式调用，逐条吐出增量。
 *
 * 这是一个 async generator：调用方 `for await` 就能拿到增量。
 * 好处是"取消"天然跟着走 —— 上层中止 signal，这里的循环就结束并发出 `aborted`。
 */
export async function* streamChat(
  request: ModelRequest,
  options: StreamOptions,
): AsyncGenerator<ModelStreamEvent> {
  const baseUrl = options.baseUrl ?? DEEPSEEK_BASE_URL
  const doFetch = options.fetchImpl ?? fetch

  const body: Record<string, unknown> = {
    model: request.model,
    messages: toWireMessages(request.messages),
    stream: true,
  }
  if (request.maxTokens !== undefined) body['max_tokens'] = request.maxTokens
  if (request.thinking !== undefined) {
    body['thinking'] = { type: request.thinking ? 'enabled' : 'disabled' }
  }
  if (request.reasoningEffort !== undefined) body['reasoning_effort'] = request.reasoningEffort
  const tools = toWireTools(request.tools)
  if (tools !== undefined) body['tools'] = tools

  // 自己的超时 + 上层的中止signal，合成一个：谁先来算谁
  const timeout = AbortSignal.timeout(STREAM_TIMEOUT_MS)
  const combined = AbortSignal.any([options.signal, timeout])

  let response: Response
  try {
    response = await doFetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: combined,
    })
  } catch (err) {
    if (options.signal.aborted) {
      yield { kind: 'done', reason: 'aborted' }
      return
    }
    if (timeout.aborted) {
      throw new ModelError('timeout', `请求超过 ${Math.round(STREAM_TIMEOUT_MS / 1000)} 秒没有响应`)
    }
    throw new ModelError('network', `连不上模型服务：${err instanceof Error ? err.message : String(err)}`)
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw classifyHttpError(response.status, text)
  }
  if (response.body === null) {
    throw new ModelError('network', '模型服务没有返回响应体')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const toolCalls = new Map<number, PartialToolCall>()
  let usage: TokenUsage | undefined
  let finishReason: string | null = null

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')

        if (line.length === 0 || !line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') continue

        let parsed: unknown
        try {
          parsed = JSON.parse(payload)
        } catch {
          // 单片坏掉不该毁掉整次回复：跳过它，后面的片还能用
          continue
        }

        const chunk = asRecord(parsed)
        const choices = chunk?.['choices']
        if (!Array.isArray(choices) || choices.length === 0) continue
        const choice = asRecord(choices[0])
        if (choice === null) continue

        usage = parseUsage(chunk?.['usage']) ?? usage

        const reason = asString(choice['finish_reason'])
        if (reason !== undefined && reason !== null) finishReason = reason

        const delta = asRecord(choice['delta'])
        if (delta === null) continue

        const thinking = asString(delta['reasoning_content'])
        if (thinking !== undefined && thinking.length > 0) {
          yield { kind: 'thinking', text: thinking }
        }

        const text = asString(delta['content'])
        if (text !== undefined && text.length > 0) {
          yield { kind: 'text', text }
        }

        const rawToolCalls = delta['tool_calls']
        if (Array.isArray(rawToolCalls)) {
          for (const entry of rawToolCalls) {
            const record = asRecord(entry)
            if (record === null) continue
            const index = asNumber(record['index']) ?? 0

            let partial = toolCalls.get(index)
            if (partial === undefined) {
              partial = { id: '', name: '', args: '' }
              toolCalls.set(index, partial)
            }

            const id = asString(record['id'])
            if (id !== undefined && id.length > 0) partial.id = id

            const fn = asRecord(record['function'])
            if (fn !== null) {
              const name = asString(fn['name'])
              if (name !== undefined && name.length > 0) partial.name = name
              const args = asString(fn['arguments'])
              if (args !== undefined) partial.args += args
            }
          }
        }
      }
    }
  } catch (err) {
    if (options.signal.aborted) {
      yield { kind: 'done', reason: 'aborted' }
      return
    }
    throw new ModelError('network', `读取流时断了：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    reader.releaseLock()
  }

  // 流读完了，把拼好的工具调用交给上层
  for (const [index, partial] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    if (partial.name.length === 0) continue

    let args: unknown = null
    try {
      args = partial.args.length === 0 ? {} : JSON.parse(partial.args)
    } catch {
      // 参数不是合法 JSON：**不在这里报错**，把它原样带上去。
      // 由工具层拿着原文去决定怎么办（多半是把它当成一次"参数非法"喂回模型），
      // 那比在这里把整轮对话打断要好。
      args = null
    }

    const call: ModelToolCall = {
      id: partial.id.length > 0 ? partial.id : `call_${index}`,
      name: partial.name,
      args,
      rawArgs: partial.args,
    }
    yield { kind: 'tool-call', call }
  }

  const reason: 'stop' | 'tool_calls' | 'length' =
    finishReason === 'tool_calls' ? 'tool_calls' : finishReason === 'length' ? 'length' : 'stop'

  yield { kind: 'done', reason, usage }
}
