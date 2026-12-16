/**
 * 接收"正在回答"的实时增量。
 *
 * 两类事件走同一条连接，但**来源不同、寿命不同**：
 *
 *   - `session` 事件 = 已经写进日记的定稿。断线重连会补齐。
 *   - `live` 事件 = 模型正在吐的字，**没写进日记**。重连不补发，也不需要补发。
 *
 * 所以这个 hook 的规矩是：定稿一到就丢掉本地的临时状态，重新问服务端要一份权威的；
 * 实时增量只用来"让画面动起来"。这样即使漏掉几条增量，最终态也一定是对的 ——
 * 界面永远不会出现"少了一段话"这种没法自己修正的错误。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

export type TurnPhase = 'idle' | 'waiting' | 'streaming'

export interface LiveState {
  readonly phase: TurnPhase
  readonly text: string
  readonly thinking: string
  readonly turn: number | null
  readonly model: string | null
  /** 上一轮怎么结束的：stop / tool_calls / length / aborted / error */
  readonly lastReason: string | null
  readonly lastError: string | null
  /**
   * 正在跑的工具名。
   *
   * 为什么界面必须有这个：工具可能跑很久（跑测试、装依赖、构建）。
   * 没有它，用户看到的是一片安静 —— 会以为卡死了，然后去点停止，
   * 而其实它正在好好干活。
   */
  readonly runningTools: readonly string[]
  /** 这一轮用过哪些工具、成功没成功、花了多久。跑完留着，让人看出"它是怎么干的" */
  readonly usedTools: readonly {
    readonly name: string
    readonly isError: boolean
    readonly durationMs: number
  }[]
  /** 上一轮的用量。带缓存命中数 —— 命中与否差一个数量级的价格，值得显示出来。 */
  readonly lastUsage: {
    readonly promptTokens: number
    readonly completionTokens: number
    readonly cacheHitTokens: number
    readonly cacheMissTokens: number
  } | null
}

const EMPTY: LiveState = {
  phase: 'idle',
  text: '',
  thinking: '',
  turn: null,
  model: null,
  lastReason: null,
  lastError: null,
  runningTools: [],
  usedTools: [],
  lastUsage: null,
}

export interface StreamHandle {
  readonly live: LiveState
  readonly connected: boolean
  /** 停止正在回答的这一轮 */
  readonly stopTurn: () => Promise<void>
}

export function useSessionStream(
  sessionId: string | null,
  onSettled: () => void,
): StreamHandle {
  const [live, setLive] = useState<LiveState>(EMPTY)
  const [connected, setConnected] = useState(false)
  const settled = useRef(onSettled)
  settled.current = onSettled

  useEffect(() => {
    if (sessionId === null) return
    setLive(EMPTY)

    const source = new EventSource(`/events?sessionId=${encodeURIComponent(sessionId)}`)

    source.addEventListener('open', () => setConnected(true))
    source.addEventListener('error', () => setConnected(false))

    // 连上（或重连上）时先问一次权威状态：断线期间发生的事只有服务端知道
    source.addEventListener('hello', () => settled.current())

    // 定稿到了：清掉临时状态，让调用方去拿权威版本
    const onSettledEvent = (): void => {
      setLive((prev) => ({ ...prev, phase: 'idle', text: '', thinking: '' }))
      settled.current()
    }
    source.addEventListener('session', onSettledEvent)

    source.addEventListener('live', (event) => {
      let parsed: unknown
      try {
        parsed = JSON.parse((event as MessageEvent).data as string)
      } catch {
        return
      }
      if (typeof parsed !== 'object' || parsed === null) return
      const record = parsed as Record<string, unknown>

      const kind = record['kind']
      if (kind === 'turn/start') {
        setLive({
          phase: 'waiting',
          text: '',
          thinking: '',
          turn: typeof record['turn'] === 'number' ? record['turn'] : null,
          model: typeof record['model'] === 'string' ? record['model'] : null,
          lastReason: null,
          lastError: null,
          runningTools: [],
          usedTools: [],
          lastUsage: null,
        })
        return
      }

      if (kind === 'tool/start') {
        const name = typeof record['name'] === 'string' ? record['name'] : '工具'
        setLive((prev) => ({
          ...prev,
          // 工具一开始跑就把状态说清楚，别让界面看着像卡住了
          phase: 'waiting',
          runningTools: [...prev.runningTools, name],
        }))
        return
      }

      if (kind === 'tool/end') {
        const name = typeof record['name'] === 'string' ? record['name'] : '工具'
        const isError = record['isError'] === true
        const durationMs = typeof record['durationMs'] === 'number' ? record['durationMs'] : 0
        setLive((prev) => {
          // 只移掉一个同名的（同一个工具可能在一轮里跑了多次）
          const index = prev.runningTools.indexOf(name)
          const running = [...prev.runningTools]
          if (index !== -1) running.splice(index, 1)
          return {
            ...prev,
            runningTools: running,
            usedTools: [...prev.usedTools, { name, isError, durationMs }],
          }
        })
        return
      }

      if (kind === 'turn/delta') {
        const text = record['text']
        const thinking = record['thinking']
        setLive((prev) => ({
          ...prev,
          phase: 'streaming',
          text: prev.text + (typeof text === 'string' ? text : ''),
          thinking: prev.thinking + (typeof thinking === 'string' ? thinking : ''),
        }))
        return
      }

      if (kind === 'turn/error') {
        setLive((prev) => ({
          ...prev,
          phase: 'idle',
          lastError: typeof record['message'] === 'string' ? record['message'] : '出错了',
        }))
        return
      }

      if (kind === 'turn/end') {
        const rawUsage = record['usage']
        const usageRecord =
          typeof rawUsage === 'object' && rawUsage !== null
            ? (rawUsage as Record<string, unknown>)
            : null
        const num = (key: string): number =>
          typeof usageRecord?.[key] === 'number' ? (usageRecord[key] as number) : 0

        setLive((prev) => ({
          ...prev,
          phase: 'idle',
          lastReason: typeof record['reason'] === 'string' ? record['reason'] : null,
          lastUsage:
            usageRecord === null
              ? prev.lastUsage
              : {
                  promptTokens: num('promptTokens'),
                  completionTokens: num('completionTokens'),
                  cacheHitTokens: num('cacheHitTokens'),
                  cacheMissTokens: num('cacheMissTokens'),
                },
        }))
        // turn/end 之后定稿的 session 事件也快到了，这里再拉一次确保不漏
        settled.current()
      }
    })

    return () => source.close()
  }, [sessionId])

  const stopTurn = useCallback(async (): Promise<void> => {
    if (sessionId === null) return
    await fetch('/api/turn/abort', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
  }, [sessionId])

  return { live, connected, stopTurn }
}
