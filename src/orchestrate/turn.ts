/**
 * 编排层：一次"用户说话 → 模型回答"的完整过程。
 *
 * 边界说清楚：
 *
 *   - **流式碎片不进日志**，只作为实时事件推给界面。进日志的只有**定稿**那一份
 *     （`assistant/frame`，以及在 S4 接上工具后的 `tool/call` / `tool/result`）。
 *     理由见 `session/types.ts` 里 `LiveEvent` 的注释和 SPEC.md。
 *   - **取消信号贯穿全程**（AGENTS.md 硬约束 8）。一次 turn 一个，从模型调用一路带到
 *     将来的工具子进程。中止之后必须收敛：这里保证一定会发出一条 `turn/end`，
 *     界面不会永远停在"正在回答"。
 *   - **同一个会话同一时刻只允许一次 turn**。不然两次回答的交错增量会拼成一段谁都读不懂的文字。
 */

import {
  ModelError,
  type ModelMessage,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelToolSpec,
} from '../llm/types.ts'
import { streamChat } from '../llm/deepseek.ts'
import { loadInstructions } from '../prompt/instructions.ts'
import { SESSION_CONTEXT } from '../prompt/system.ts'
import type { SessionLog } from '../session/log.ts'
import type { ContentBlock, LiveEvent, TokenUsage } from '../session/types.ts'
import {
  requestApprovalOnLog,
  toolNeedsApproval,
  type ApprovalHandler,
} from '../policy/approval.ts'
import { runTool } from '../tools/index.ts'
import type {
  HistoryAccess,
  OrchestratorApi,
  ToolAudience,
  ToolResult,
  TodoAccess,
} from '../tools/types.ts'
import { maybeCompact } from './compact.ts'
import { renderHistoryRange } from './history.ts'

/** 单次回复的输出上限。留足空间，但不让它无限写下去。 */
const DEFAULT_MAX_TOKENS = 8192

/** 重试策略：只重试值得重试的错（限流、超时、5xx、网络），别的重试一万次也一样。 */
const MAX_ATTEMPTS = 3
const RETRY_BASE_DELAY_MS = 600

/**
 * 一次 turn 最多走几步（每步 = 一次模型请求 + 它引发的工具调用）。
 *
 * **必须有这个上限。** 模型完全可能陷入"读一下、再读一下"的循环，
 * 一个没有上限的循环会把你的 token 烧光，而且它自己不会停。
 * 到了上限就明确告诉用户"停了，你可以让我继续" —— 而不是静默地一直跑。
 */
const MAX_STEPS = 24

/** 单个工具的默认超时（工具自己声明的话以它为准） */
const DEFAULT_TOOL_TIMEOUT_MS = 120_000

export type LiveListener = (event: LiveEvent) => void

/** 模型流式调用入口（默认是 streamChat；测试可替换） */
export type StreamFn = (
  request: ModelRequest,
  options: { readonly apiKey: string; readonly signal: AbortSignal },
) => AsyncIterable<ModelStreamEvent>

/** 发实时事件时不用自己编号和时间 —— 由 emit 补上 */
type LiveInput =
  | { readonly kind: 'turn/start'; readonly turn: number; readonly model: string }
  | { readonly kind: 'turn/delta'; readonly text?: string; readonly thinking?: string }
  | {
      readonly kind: 'turn/end'
      readonly turn: number
      readonly reason: string
      readonly usage?: TokenUsage
    }
  | { readonly kind: 'turn/error'; readonly message: string; readonly code: string }
  | { readonly kind: 'tool/start'; readonly callId: string; readonly name: string }
  | {
      readonly kind: 'tool/end'
      readonly callId: string
      readonly name: string
      readonly isError: boolean
      readonly durationMs: number
    }

export interface TurnDeps {
  readonly log: SessionLog
  readonly model: string
  readonly workspace: string
  /** 每次调用现取，这样在界面上换 key 立刻生效，不用重启 */
  readonly apiKey: () => string | null
  readonly systemPrompt: string
  /** 注册表里的工具说明。顺序稳定，前缀缓存才命中得了 */
  readonly tools: readonly ModelToolSpec[]
  readonly maxTokens?: number
  /** 工具默认超时，工具自己声明的以它为上限 */
  readonly toolTimeoutMs?: number
  /** 主控会话才有：编排类工具通过它派发 / 等待任务 */
  readonly orchestrator?: OrchestratorApi
  /** 审批入口；缺省时写进本会话日志并等待决定 */
  readonly approval?: ApprovalHandler
  /** 工具角色（决定注册表里哪些名字允许被调用） */
  readonly audience?: ToolAudience
  /** agent 数据目录（可选，用来读取全局 AGENTS.md） */
  readonly agentHome?: string
  /** 上下文压缩阈值（测试用；默认读环境变量 / 常量） */
  readonly compactThresholdTokens?: number
  /** 测试接缝：替换模型流式调用 */
  readonly stream?: StreamFn
}

export interface TurnHandle {
  readonly turn: number
  readonly model: string
  /** 流式增量与状态变化 */
  subscribe(listener: LiveListener): () => void
  /** 中止这一次 turn。已经结束的话什么也不做。 */
  abort(reason?: string): void
  /** 等这一次 turn 彻底结束（包括写盘） */
  finished(): Promise<TurnResult>
}

export interface TurnResult {
  readonly reason: string
  readonly text: string
  readonly thinking: string
  readonly usage: TokenUsage | undefined
  readonly error: string | null
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 一个会话同时只能跑一次 turn */
const running = new Map<string, TurnHandle>()

/**
 * 每个会话一条实时总线。
 *
 * 为什么总线是**按会话**而不是挂在某一次 turn 上：界面可能同时开着几个连接
 * （比如两个标签页，或者刷新时旧的还没断）。它们订阅的都是"这个会话正在发生什么"，
 * 而不是"我这一次调用的返回值"。挂在 turn 上会让新连接看不到正在吐的字。
 */
const buses = new Map<string, Set<LiveListener>>()

export function attachLive(sessionId: string, listener: LiveListener): () => void {
  let bus = buses.get(sessionId)
  if (bus === undefined) {
    bus = new Set()
    buses.set(sessionId, bus)
  }
  bus.add(listener)
  return () => {
    bus?.delete(listener)
    if (bus !== undefined && bus.size === 0) buses.delete(sessionId)
  }
}

function publishLive(sessionId: string, event: LiveEvent): void {
  const bus = buses.get(sessionId)
  if (bus === undefined) return
  for (const listener of [...bus]) {
    try {
      listener(event)
    } catch {
      // 单个订阅者出错不能影响这一轮，也不能影响别的订阅者
    }
  }
}

export function isBusy(sessionId: string): boolean {
  return running.has(sessionId)
}

/** 中止某个会话正在跑的 turn；返回是否真的中止了什么 */
export function abortSession(sessionId: string): boolean {
  const handle = running.get(sessionId)
  if (handle === undefined) return false
  handle.abort('用户点了停止')
  return true
}

export function startTurn(deps: TurnDeps): TurnHandle {
  const { log } = deps
  const sessionId = log.sessionId

  if (running.has(sessionId)) {
    throw new Error('这个会话正在回答上一条，等它说完或先点停止。')
  }

  const turn = (log.state.openTurn ?? 0) + 1
  const controller = new AbortController()
  const listeners = new Set<LiveListener>()
  let liveSeq = 0
  let closed = false

  const emit = (event: LiveInput): void => {
    if (closed) return
    liveSeq += 1
    const full = { ...event, seq: liveSeq, ts: Date.now() } as LiveEvent
    // 两处都发：总线（所有开着的连接）和本次 turn 自己的订阅者（测试和调用方）
    publishLive(sessionId, full)
    for (const listener of [...listeners]) {
      try {
        listener(full)
      } catch {
        // 单个订阅者出错不能影响这一轮
      }
    }
  }

  emit({ kind: 'turn/start', turn, model: deps.model })
  log.append('turn/start', { turn })

  const result = runTurn(deps, turn, controller, emit).finally(() => {
    closed = true
    running.delete(sessionId)
  })

  const handle: TurnHandle = {
    turn,
    model: deps.model,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    abort(reason) {
      if (!controller.signal.aborted) {
        controller.abort(reason === undefined ? new Error('aborted') : new Error(reason))
      }
    },
    finished: () => result,
  }

  running.set(sessionId, handle)
  return handle
}

async function runTurn(
  deps: TurnDeps,
  turn: number,
  controller: AbortController,
  emit: (event: LiveInput) => void,
): Promise<TurnResult> {
  const { log } = deps

  /** 一次 step 的产物：模型这一步说了什么、要调什么、以及调完的结果 */
  interface StepRecord {
    text: string
    thinking: string
    calls: { id: string; name: string; args: unknown; rawArgs: string }[]
    results: { callId: string; output: string; isError: boolean }[]
  }

  const steps: StepRecord[] = []
  let usage: TokenUsage | undefined
  let errorMessage: string | null = null
  let reason = 'stop'

  const apiKey = deps.apiKey()
  if (apiKey === null) {
    errorMessage = '还没有配置 API key。在左侧「设置」里填一把再试。'
    emit({ kind: 'turn/error', message: errorMessage, code: 'no-api-key' })
    log.append('turn/end', { turn, reason: 'error' })
    emit({ kind: 'turn/end', turn, reason: 'error' })
    return { reason: 'error', text: '', thinking: '', usage: undefined, error: errorMessage }
  }

  // 项目约定（AGENTS.md）：turn 开始时读一次，作为 system 消息进序列（常量系统提示不变）
  const instructions = loadInstructions({
    workspace: deps.workspace,
    ...(deps.agentHome === undefined ? {} : { agentHome: deps.agentHome }),
  })

  // 上下文压缩（M2）：较早的历史 → 一条 compaction 事件 + 摘要消息，原文仍在日志里。
  // 这是优化，失败不该阻断本轮回复。
  try {
    await maybeCompact({
      log,
      model: deps.model,
      apiKey,
      signal: controller.signal,
      ...(deps.compactThresholdTokens === undefined
        ? {}
        : { thresholdTokens: deps.compactThresholdTokens }),
    })
  } catch {
    // 忽略压缩失败，继续正常对话
  }

  const history: HistoryAccess = {
    read: (fromSeq, toSeq, maxChars) => renderHistoryRange(log, fromSeq, toSeq, maxChars),
  }
  const todos: TodoAccess = {
    replace: (items) => {
      log.append('todo/update', { items })
      const done = items.filter((item) => item.status === 'done').length
      return {
        text: `待办已更新（共 ${items.length} 项，已完成 ${done} 项）。`,
        isError: false,
        code: null,
      }
    },
  }
  const approvalHandler: ApprovalHandler =
    deps.approval ??
    ((input, signal) => requestApprovalOnLog(log, input, signal))
  const stream: StreamFn = deps.stream ?? streamChat

  /**
   * **对话起点：进入这一轮之前日志里的内容。**
   *
   * 进这一轮之后日志会继续长（每一步都追加 `assistant/frame` 和 `tool/call`），
   * 但发给模型的消息**不能**直接照日志拼：
   *
   * 日志里"助手说的话"和"它要调的工具"是两条独立事件，照日志拼会得到两条助手消息，
   * 同一句话于是在对话里出现两遍。而协议里它们本该是**一条**助手消息
   * ——文本 + 它请求的那几个工具调用。
   *
   * 所以把基线定住，本轮的每一步按"步"追加在它后面。
   * 日志仍然是唯一真相源（基线就是从它读的），这里只是**重新组织**，不是另存一份状态。
   */
  const baseline = log.state.messages

  const buildMessages = (): ModelMessage[] => {
    const messages: ModelMessage[] = [
      { role: 'system', content: deps.systemPrompt },
      {
        role: 'system',
        content: SESSION_CONTEXT({ workspace: deps.workspace, sandboxMode: log.state.sandboxMode }),
      },
    ]
    if (instructions !== null) {
      messages.push({ role: 'system', content: instructions })
    }

    for (const message of baseline) {
      if (message.role === 'user') {
        messages.push({ role: 'user', content: message.text })
        continue
      }
      if (message.role === 'assistant') {
        const text = message.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('')
        if (text.length === 0) continue
        // 思考内容**不回传**（SPEC.md 第 6.2 节）。实测在 DeepSeek 上回不回传都被忽略，
        // 那就选更干净的一边：请求体里不出现它，也不依赖"服务端会忽略"这个未承诺行为。
        messages.push({ role: 'assistant', content: text })
        continue
      }
      if (message.role === 'tool-call') {
        const call = {
          id: message.callId,
          name: message.name,
          args: message.args,
          rawArgs:
            typeof message.args === 'string' ? message.args : JSON.stringify(message.args ?? {}),
        }
        const last = messages[messages.length - 1]
        // 相邻的纯工具调用合并进同一条助手消息（一次回复点几个工具 = 一条消息）
        if (last !== undefined && last.role === 'assistant' && last.content === '' && last.toolCalls !== undefined) {
          messages[messages.length - 1] = { ...last, toolCalls: [...last.toolCalls, call] }
        } else {
          messages.push({ role: 'assistant', content: '', toolCalls: [call] })
        }
        continue
      }
      if (message.role === 'compaction') {
        messages.push({
          role: 'system',
          content:
            `【较早对话的摘要（覆盖事件 #${message.fromSeq}–#${message.toSeq}）】\n${message.summary}\n` +
            `（如果需要原文，可调用 read_history 工具，传入 fromSeq=${message.fromSeq}、toSeq=${message.toSeq}。）`,
        })
        continue
      }
      const text = message.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('')
      messages.push({
        role: 'tool',
        content: message.isError ? `（这次调用失败了）\n${text}` : text,
        toolCallId: message.callId,
      })
    }

    // 本轮已走过的步：每一步 = 一条助手消息（含它请求的工具调用）+ 那些调用的结果
    for (const step of steps) {
      if (step.text.length > 0 || step.calls.length > 0) {
        messages.push({
          role: 'assistant',
          content: step.text,
          ...(step.calls.length > 0
            ? {
                toolCalls: step.calls.map((call) => ({
                  id: call.id,
                  name: call.name,
                  args: call.args,
                  rawArgs: call.rawArgs,
                })),
              }
            : {}),
        })
      }
      for (const result of step.results) {
        messages.push({
          role: 'tool',
          content: result.isError ? `（这次调用失败了）\n${result.output}` : result.output,
          toolCallId: result.callId,
        })
      }
    }

    return messages
  }

  try {
    for (let stepIndex = 1; stepIndex <= MAX_STEPS; stepIndex++) {
      if (controller.signal.aborted) {
        reason = 'aborted'
        break
      }

      log.append('step/start', { step: stepIndex })

      const record: StepRecord = { text: '', thinking: '', calls: [], results: [] }
      steps.push(record)

      const request: ModelRequest = {
        model: deps.model,
        messages: buildMessages(),
        tools: deps.tools,
        maxTokens: deps.maxTokens ?? DEFAULT_MAX_TOKENS,
        thinking: true,
      }

      let stepFailed = false
      let attempt = 0
      for (;;) {
        attempt += 1
        try {
          for await (const event of stream(request, { apiKey, signal: controller.signal })) {
            if (event.kind === 'text') {
              record.text += event.text
              emit({ kind: 'turn/delta', text: event.text })
            } else if (event.kind === 'thinking') {
              record.thinking += event.text
              emit({ kind: 'turn/delta', thinking: event.text })
            } else if (event.kind === 'tool-call') {
              record.calls.push(event.call)
            } else {
              reason = event.reason
              if (event.usage !== undefined) usage = event.usage
            }
          }
          break
        } catch (err) {
          const modelError =
            err instanceof ModelError
              ? err
              : new ModelError('network', err instanceof Error ? err.message : String(err))

          if (controller.signal.aborted) {
            reason = 'aborted'
            stepFailed = true
            break
          }

          if (modelError.retryable && attempt < MAX_ATTEMPTS) {
            // 退避重试：让它喘口气再试，别把限流打成封禁
            await sleep(RETRY_BASE_DELAY_MS * attempt)
            continue
          }

          errorMessage = modelError.message
          reason = 'error'
          emit({ kind: 'turn/error', message: modelError.message, code: modelError.code })
          stepFailed = true
          break
        }
      }

      // 这一步模型说了什么，先定稿落盘。
      // 放在执行工具之前：否则中途崩掉，它已经说出口的话就丢了。
      const stepBlocks: ContentBlock[] = []
      if (record.thinking.length > 0) stepBlocks.push({ kind: 'thinking', text: record.thinking })
      if (record.text.length > 0) stepBlocks.push({ kind: 'text', text: record.text })
      if (stepBlocks.length > 0) log.append('assistant/frame', { blocks: stepBlocks })

      if (stepFailed) break

      // 没有工具要调 —— 这一轮结束了
      if (record.calls.length === 0) {
        log.append('step/end', { step: stepIndex })
        break
      }

      // 有工具要调：逐个执行，结果落盘并喂回下一步
      for (const call of record.calls) {
        if (controller.signal.aborted) {
          // 中止发生在两个工具之间：给**没有执行**的调用补一条合成结果。
          // 不补的话，日志里会留下一个永远没有结果的工具调用，
          // 回放出来的工具历史是残缺的，下次发给模型还会被协议拒绝。
          const text = '（这一步被取消了，工具没有执行。）'
          log.append('tool/result', {
            callId: call.id,
            blocks: [{ kind: 'text', text }],
            isError: true,
            code: 'COMMAND_ABORTED',
            durationMs: 0,
          })
          record.results.push({ callId: call.id, output: text, isError: true })
          continue
        }

        log.append('tool/call', { callId: call.id, name: call.name, args: call.args })
        emit({ kind: 'tool/start', callId: call.id, name: call.name })

        const callArgs = asArgs(call.args)
        let granted = true
        if (toolNeedsApproval(call.name, log.state.sandboxMode)) {
          const target = approvalTarget(call.name, callArgs)
          const decision = await approvalHandler(
            { toolName: call.name, target, args: call.args },
            controller.signal,
          )
          granted = decision === 'allow'
        }

        const started = Date.now()
        let result: ToolResult
        if (!granted) {
          const target = approvalTarget(call.name, callArgs)
          result = {
            text:
              `用户拒绝了这次操作（${target}）。` +
              '请换一种不需要该操作的方式，或者告诉用户需要批准后重试。',
            isError: true,
            code: 'APPROVAL_DENIED',
          }
        } else {
          result = await runTool(call.name, callArgs, {
            workspace: deps.workspace,
            mode: log.state.sandboxMode,
            signal: controller.signal,
            defaultTimeoutMs: deps.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
            ...(deps.orchestrator === undefined ? {} : { orchestrator: deps.orchestrator }),
            ...(deps.audience === undefined ? {} : { audience: deps.audience }),
            history,
            todos,
          })
        }
        const durationMs = Date.now() - started

        log.append('tool/result', {
          callId: call.id,
          blocks: [{ kind: 'text', text: result.text }],
          isError: result.isError,
          code: result.code,
          durationMs,
        })
        emit({
          kind: 'tool/end',
          callId: call.id,
          name: call.name,
          isError: result.isError,
          durationMs,
        })

        record.results.push({ callId: call.id, output: result.text, isError: result.isError })
      }

      log.append('step/end', { step: stepIndex })

      if (stepIndex === MAX_STEPS) {
        errorMessage = `已经连着做了 ${MAX_STEPS} 步（每步一次工具调用），停下来让你看看。你可以让我继续。`
        emit({ kind: 'turn/error', message: errorMessage, code: 'step-limit' })
        reason = 'step-limit'
        break
      }
    }
  } finally {
    // 无论怎么结束，都留下 turn/end。
    // 少了它，界面会永远停在"正在回答"—— 这是绝不能发生的一种坏状态。
    if (controller.signal.aborted) reason = 'aborted'

    log.append('turn/end', { turn, reason })
    emit({ kind: 'turn/end', turn, reason, ...(usage === undefined ? {} : { usage }) })
  }

  const finalText = steps.map((step) => step.text).join('')
  const finalThinking = steps.map((step) => step.thinking).join('')

  return {
    reason,
    text: finalText,
    thinking: finalThinking,
    usage,
    error: errorMessage,
  }
}

/** 模型给的参数可能是任意 JSON。工具只接受对象，别的形状包一层告诉它 */
function asArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  return { value: raw }
}

/** 审批面板上显示的动作名；同一 target 的「本会话总是允许」才会命中 */
function approvalTarget(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'run_command' && typeof args['command'] === 'string') {
    return `run_command: ${args['command']}`
  }
  let rendered = ''
  try {
    rendered = JSON.stringify(args) ?? ''
  } catch {
    rendered = ''
  }
  return rendered.length > 0 ? `${toolName}: ${rendered.slice(0, 300)}` : toolName
}
