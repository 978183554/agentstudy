/**
 * M2 验收：追加式压缩 + 压缩区间按需展开（O5）。
 *
 * 不调用模型：摘要器通过测试接缝注入；投影/展开都从真实事件日志驱动。
 * 用法：node scripts/verify-m2.ts
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../src/session/store.ts'
import { deriveMessages } from '../src/session/projection.ts'
import { toModelMessages } from '../src/prompt/assemble.ts'
import { maybeCompact, planCompaction, estimateTokens } from '../src/orchestrate/compact.ts'
import { renderHistoryRange } from '../src/orchestrate/history.ts'
import { runTool } from '../src/tools/index.ts'

const results: { name: string; ok: boolean; detail: string[] }[] = []

function record(name: string, ok: boolean, detail: string[] = []): void {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? '  ✔' : '  ✘'} ${name}\n`)
  for (const line of detail) process.stdout.write(`     ${line}\n`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const signal = (): AbortSignal => new AbortController().signal

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'agent-verify-m2-'))
  process.stdout.write(`\nM2 验收（临时目录 ${root}）\n\n`)
  const workspace = join(root, 'workspace')

  try {
    const store = await openStore(join(root, 'home'))

    /* ------------------------------------------------- 1. 投影 + 原文保留 */
    {
      const log = await store.create('压缩投影', workspace)
      log.append('user/message', { text: '第一问' })
      log.append('assistant/frame', { blocks: [{ kind: 'text', text: '第一答' }] })
      log.append('user/message', { text: '第二问' })
      log.append('assistant/frame', { blocks: [{ kind: 'text', text: '第二答' }] })

      const messageEvents = log.all().filter((event) => event.type === 'user/message' || event.type === 'assistant/frame')
      const fromSeq = messageEvents[0]?.seq
      const toSeq = messageEvents[1]?.seq
      assert(fromSeq !== undefined && toSeq !== undefined, '缺少消息事件')
      const eventsBefore = log.all().length

      log.append('compaction', { fromSeq, toSeq, summary: '摘要A' })

      const state = log.state
      const first = state.messages[0]
      const modelMessages = toModelMessages(state.messages)
      const summaryInModel = modelMessages.some(
        (message) => message.role === 'system' && message.content.includes('摘要A'),
      )
      const replayed = deriveMessages(log.all())
      record(
        '1. 压缩投影：区间被摘要替换，原文事件仍在日志里',
        first?.role === 'compaction' &&
          state.messages.length === 3 &&
          log.all().length === eventsBefore + 1 &&
          log.all().some((event) => event.type === 'user/message' && (event.data as { text?: string }).text === '第一问') &&
          JSON.stringify(replayed) === JSON.stringify(state.messages) &&
          summaryInModel,
        [
          `消息数 4 → ${state.messages.length}，首条角色 = ${first?.role}`,
          `日志事件只增不减：${eventsBefore} → ${log.all().length}；原用户消息仍在日志中`,
          '重放（deriveMessages）与运行态逐字节一致；摘要进入模型消息',
        ],
      )
      assert(first?.role === 'compaction', '压缩后首条应为摘要消息')

      /* ------------------------------------------- 2. 按需展开（read_history） */
      const expanded = renderHistoryRange(log, fromSeq, toSeq, 5000)
      const history = { read: (f: number, t: number, m: number) => renderHistoryRange(log, f, t, m) }
      const toolResult = await runTool(
        'read_history',
        { fromSeq, toSeq, maxChars: 5000 },
        {
          workspace,
          mode: 'workspace-write',
          signal: signal(),
          defaultTimeoutMs: 5000,
          audience: 'worker',
          history,
        },
      )
      record(
        '2. 按需展开：read_history 能取回被压缩区间的原文',
        expanded.text.includes('第一问') &&
          expanded.text.includes('第一答') &&
          !expanded.text.includes('第二问') &&
          !toolResult.isError &&
          toolResult.text.includes('第一问'),
        [
          `区间 #${fromSeq}–#${toSeq} 展开后包含「第一问/第一答」，不包含区间外的「第二问」`,
          '通过工具层调用 read_history 同样能展开',
        ],
      )
      assert(toolResult.text.includes('第一问'), 'read_history 没有返回原文')
    }

    /* ------------------------------------------------ 3. 压缩计划与 token 估算 */
    {
      const log = await store.create('压缩计划', workspace)
      for (let i = 0; i < 10; i += 1) {
        log.append('user/message', { text: `问题 ${i}：` + '细节'.repeat(20) })
        log.append('assistant/frame', { blocks: [{ kind: 'text', text: `回答 ${i}：` + '结论'.repeat(20) }] })
      }
      const messages = log.state.messages
      const tokens = estimateTokens(messages)
      const plan = planCompaction(messages)
      record(
        '3. 压缩计划：保留最近 14 条，切点落在用户消息边界',
        plan !== null &&
          plan.prefix.length === 6 &&
          plan.keep.length === 14 &&
          plan.fromSeq === messages[0]?.eventSeq &&
          plan.toSeq === messages[5]?.eventSeq &&
          tokens > 0,
        [
          `20 条消息 → 压缩前 6 条 / 保留 14 条；区间 #${plan?.fromSeq}–#${plan?.toSeq}`,
          `token 估算 = ${tokens}`,
        ],
      )
      assert(plan !== null && plan.prefix.length === 6, '压缩计划不符合预期')
    }

    /* ------------------------------------------------ 4. maybeCompact 端到端 */
    {
      const log = await store.create('触发压缩', workspace)
      for (let i = 0; i < 10; i += 1) {
        log.append('user/message', { text: `问题 ${i}` })
        log.append('assistant/frame', { blocks: [{ kind: 'text', text: `回答 ${i}` }] })
      }
      const userEventsBefore = log.all().filter((event) => event.type === 'user/message').length
      let captured = ''
      const changed = await maybeCompact({
        log,
        model: 'test-model',
        apiKey: 'test-key',
        signal: signal(),
        thresholdTokens: 1,
        summarize: async (transcript) => {
          captured = transcript
          return '这是压缩摘要'
        },
      })
      const first = log.state.messages[0]
      const userEventsAfter = log.all().filter((event) => event.type === 'user/message').length
      const second = await maybeCompact({
        log,
        model: 'test-model',
        apiKey: 'test-key',
        signal: signal(),
        thresholdTokens: 1,
        summarize: async () => '不应该再调用',
      })
      const skipped = await maybeCompact({
        log,
        model: 'test-model',
        apiKey: 'test-key',
        signal: signal(),
        thresholdTokens: 1_000_000,
        summarize: async () => '不应该调用',
      })
      record(
        '4. maybeCompact：超过阈值才压缩，追加事件且不删原文',
        changed &&
          captured.includes('问题 0') &&
          first?.role === 'compaction' &&
          first.summary === '这是压缩摘要' &&
          userEventsBefore === userEventsAfter &&
          !second &&
          !skipped,
        [
          `摘要器拿到最早的消息（问题 0）并返回摘要；首条消息角色 = ${first?.role}`,
          `用户消息事件数保持 ${userEventsBefore}（原文未删除）`,
          '压缩后剩余历史不足以再压 → 跳过；阈值很高 → 跳过',
        ],
      )
      assert(changed && first?.role === 'compaction', 'maybeCompact 没有按预期压缩')
      assert(second === false && skipped === false, '不应重复压缩或越过阈值压缩')
    }

    /* ------------------------------------------- 5. 摘要不压摘要（分段累积） */
    {
      const log = await store.create('分段摘要', workspace)
      for (let i = 0; i < 10; i += 1) {
        log.append('user/message', { text: `早期问题 ${i}` })
        log.append('assistant/frame', { blocks: [{ kind: 'text', text: `早期回答 ${i}` }] })
      }
      const firstChanged = await maybeCompact({
        log,
        model: 'test-model',
        apiKey: 'test-key',
        signal: signal(),
        thresholdTokens: 1,
        summarize: async () => '第一段摘要',
      })
      assert(firstChanged, '第一次压缩失败')
      for (let i = 0; i < 5; i += 1) {
        log.append('user/message', { text: `新问题 ${i}` })
        log.append('assistant/frame', { blocks: [{ kind: 'text', text: `新回答 ${i}` }] })
      }
      let captured = ''
      const secondChanged = await maybeCompact({
        log,
        model: 'test-model',
        apiKey: 'test-key',
        signal: signal(),
        thresholdTokens: 1,
        summarize: async (transcript) => {
          captured = transcript
          return '第二段摘要'
        },
      })
      const heads = log.state.messages.slice(0, 2)
      record(
        '5. 摘要不压摘要：已有摘要固定，只压它之后的新内容',
        secondChanged &&
          heads[0]?.role === 'compaction' &&
          heads[0]?.summary === '第一段摘要' &&
          heads[1]?.role === 'compaction' &&
          heads[1]?.summary === '第二段摘要' &&
          !captured.includes('第一段摘要'),
        [
          `两次压缩后窗口头部：${heads.map((message) => message.role).join(' / ')}`,
          `头部摘要：${heads.map((message) => (message.role === 'compaction' ? message.summary : '-')).join(' / ')}`,
          '第二次摘要的输入不包含第一段摘要（只压新内容）',
        ],
      )
      assert(secondChanged, '第二次压缩失败')
      assert(!captured.includes('第一段摘要'), '摘要输入不应包含旧摘要')
    }

    /* ---------------------------------------------------- 6. todo 列表 */
    {
      const log = await store.create('待办', workspace)
      const ctx = {
        workspace,
        mode: 'workspace-write' as const,
        signal: signal(),
        defaultTimeoutMs: 5000,
        audience: 'master' as const,
        todos: {
          replace: (items: readonly { text: string; status: 'pending' | 'in_progress' | 'done' }[]) => {
            log.append('todo/update', { items })
            return { text: '已更新', isError: false, code: null }
          },
        },
      }
      const result = await runTool(
        'update_todos',
        {
          items: [
            { text: '写测试', status: 'in_progress' },
            { text: '跑验收', status: 'pending' },
          ],
        },
        ctx,
      )
      const bad = await runTool('update_todos', { items: [{ text: 'x', status: 'oops' }] }, ctx)
      const todos = log.state.todos
      record(
        '6. todo：update_todos 写成事件、校验状态、投影成列表',
        !result.isError &&
          todos.length === 2 &&
          todos[0]?.status === 'in_progress' &&
          todos[1]?.text === '跑验收' &&
          bad.isError &&
          bad.code === 'ARGS_INVALID',
        [
          `事件投影出 ${todos.length} 项待办`,
          `非法 status → ${String(bad.code)}`,
        ],
      )
      assert(!result.isError && todos.length === 2, 'todo 没有正确投影')
      assert(bad.isError && bad.code === 'ARGS_INVALID', '非法 status 应被拒绝')
    }

    await store.closeAll()
  } catch (err) {
    record('验收过程中出现异常', false, [err instanceof Error ? err.stack ?? err.message : String(err)])
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }

  const failed = results.filter((item) => !item.ok)
  process.stdout.write(
    `\n${failed.length === 0 ? '全部通过' : `${failed.length} 条未通过`}  (${results.length - failed.length}/${results.length})\n\n`,
  )
  if (failed.length > 0) process.exitCode = 1
}

await main()
