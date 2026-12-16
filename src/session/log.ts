/**
 * 追加式日志 —— 会话的"账本"。
 *
 * 它只做四件事：
 *   1. 记一条（append）：分配序号、叠进内存状态、通知落盘、广播给订阅者
 *   2. 念出来（all / after）
 *   3. 订阅（subscribe）：新事件实时推给订阅者（SSE 连接）
 *   4. 对外暴露"现在的状态"，但那份状态随时可以重新算出来
 *
 * 关于「内存里的 state」：它是**缓存**，不是资料。
 * 把它删掉，用 all() 重新 fold 一遍，结果逐字节相同 —— 验收第 1 条就是在验这件事。
 *
 * 这个文件刻意不碰磁盘：落盘由 store.ts 通过 sink 注入。
 * 这样日志的语义（序号、顺序、广播）可以脱离文件系统单独推理和测试。
 */

import { applyEvent, fold, type SessionState } from './projection.ts'
import type { EventDataMap, RawEvent, Seq, SessionEvent, SessionEventType } from './types.ts'

/** 落盘回调。store.ts 会把它接到会话文件的同步写上。 */
export type EventSink = (event: SessionEvent) => void

export type EventListener = (event: RawEvent) => void

export interface SessionLog {
  readonly sessionId: string
  /** 当前最大序号；等于事件条数（序号从 1 开始且连续） */
  readonly lastSeq: Seq
  /** 算出来的当前状态。可以随时丢弃重算。 */
  readonly state: SessionState
  append<K extends SessionEventType>(type: K, data: EventDataMap[K]): SessionEvent
  /** 全部事件的快照副本 */
  all(): readonly RawEvent[]
  /** 序号 **大于** seq 的事件快照副本。断线重连补发就用它。 */
  after(seq: Seq): readonly RawEvent[]
  subscribe(listener: EventListener): () => void
  listenerCount(): number
}

export function createLog(
  sessionId: string,
  existing: readonly RawEvent[],
  sink: EventSink,
): SessionLog {
  const events: RawEvent[] = [...existing]
  let state = fold(events)
  const listeners = new Set<EventListener>()

  return {
    sessionId,

    get lastSeq(): Seq {
      return events.length
    },

    get state(): SessionState {
      return state
    },

    append<K extends SessionEventType>(type: K, data: EventDataMap[K]): SessionEvent {
      const seq = events.length + 1
      // 唯一一处断言：K 已经把 type 和 data 的对应关系钉死了，
      // 但 TypeScript 无法自行证明「映射联合类型的一个成员」——这是它的已知局限。
      const event = { seq, ts: Date.now(), type, data } as SessionEvent

      // 先落盘，再进内存。顺序不能反：
      // 反过来的话，写盘失败会留下一份「内存有、磁盘没有」的日志，
      // 那就等于又出现了两个真相源。这条不变式值得用一次同步写来换 ——
      // **内存里的每一条事件，都已经在磁盘上了。**
      // sink 抛错时这里什么都不改，seq 也不会被消耗掉。
      sink(event)

      events.push(event)
      state = applyEvent(state, event)

      // 复制一份再遍历：订阅者在回调里退订不会影响本次派发。
      for (const listener of [...listeners]) {
        try {
          listener(event)
        } catch {
          // 单个订阅者出错不能影响账本本身，也不能影响其他订阅者
        }
      }

      return event
    },

    all(): readonly RawEvent[] {
      return [...events]
    },

    after(seq: Seq): readonly RawEvent[] {
      // 事件 i 的序号是 i+1，所以「序号 > seq」恰好是 slice(seq)。
      // slice 返回副本，之后 append 不会影响已经交出去的这一份 ——
      // 这正是 server.ts 里「补发与订阅之间不留缝」所依赖的性质。
      return events.slice(seq)
    },

    subscribe(listener: EventListener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    listenerCount(): number {
      return listeners.size
    },
  }
}
