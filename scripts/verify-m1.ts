/**
 * M1 验收：审批流 / AGENTS.md 注入 / 目录浏览器 / 工具角色边界 / 路径边界。
 *
 * 不调用模型，也不需要 API key。
 * 用法：node scripts/verify-m1.ts
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../src/session/store.ts'
import type { SessionLog } from '../src/session/log.ts'
import type { ModelRequest, ModelStreamEvent } from '../src/llm/types.ts'
import { hasSessionApproval, requestApprovalOnLog, toolNeedsApproval } from '../src/policy/approval.ts'
import { loadInstructions } from '../src/prompt/instructions.ts'
import { startTurn } from '../src/orchestrate/turn.ts'
import { runTool, toolSpecs } from '../src/tools/index.ts'
import { listWorkspaceDirectory } from '../src/surface/fs-browse.ts'

const results: { name: string; ok: boolean; detail: string[] }[] = []

function record(name: string, ok: boolean, detail: string[] = []): void {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? '  ✔' : '  ✘'} ${name}\n`)
  for (const line of detail) process.stdout.write(`     ${line}\n`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const signal = (): AbortSignal => new AbortController().signal

function pendingIds(log: SessionLog): string[] {
  return Object.values(log.state.approvals)
    .filter((approval) => approval.decision === null)
    .map((approval) => approval.requestId)
}

async function waitForPending(log: SessionLog, previous: readonly string[]): Promise<string> {
  for (let i = 0; i < 50; i += 1) {
    const fresh = pendingIds(log).find((id) => !previous.includes(id))
    if (fresh !== undefined) return fresh
    await sleep(30)
  }
  throw new Error('等待审批请求事件超时')
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'agent-verify-m1-'))
  process.stdout.write(`\nM1 验收（临时目录 ${root}）\n\n`)

  try {
    const workspace = join(root, 'workspace')
    const agentHome = join(root, 'agent-home')
    await mkdir(join(workspace, 'src'), { recursive: true })
    await mkdir(agentHome, { recursive: true })
    await writeFile(join(workspace, 'AGENTS.md'), '项目约定：运行 npm test 验证。\n')
    await writeFile(join(agentHome, 'AGENTS.md'), '全局约定：用中文回答。\n')
    await writeFile(join(workspace, 'src', 'a.ts'), 'export const a = 1\n')

    /* ------------------------------------------------------- 1. AGENTS.md */
    {
      const loaded = loadInstructions({ workspace, agentHome })
      const none = loadInstructions({
        workspace: join(root, 'no-agents'),
        agentHome: join(root, 'no-agents-home'),
      })
      record(
        '1. AGENTS.md 注入：全局 + 项目约定都作为消息内容读出',
        loaded !== null &&
          loaded.includes('项目约定：运行 npm test 验证') &&
          loaded.includes('全局约定：用中文回答') &&
          none === null,
        [
          `读到 ${loaded?.length ?? 0} 字符（含全局与项目两份 AGENTS.md）`,
          '没有 AGENTS.md 的工作区返回 null（不注入空消息）',
        ],
      )
      assert(none === null, '没有 AGENTS.md 时应返回 null')
    }

    /* -------------------------------------------------------- 2. 审批状态机 */
    {
      const store = await openStore(join(root, 'home-approval'))
      const log = await store.create('审批验收', workspace)
      log.append('sandbox/mode', { mode: 'workspace-write' })
      const target = 'run_command: npm test'

      // 2a. allow once
      const before1 = pendingIds(log)
      const p1 = requestApprovalOnLog(log, { toolName: 'run_command', target, args: { command: 'npm test' } }, signal())
      const id1 = await waitForPending(log, before1)
      const pending = log.state.approvals[id1]
      assert(pending !== undefined && pending.decision === null, 'approval/request 后应处于待批状态')
      log.append('approval/decision', { requestId: id1, decision: 'allow', scope: 'once' })
      const r1 = await p1
      assert(r1 === 'allow', 'allow once 应返回 allow')

      // 2b. session allow + 自动放行
      const before2 = pendingIds(log)
      const p2 = requestApprovalOnLog(log, { toolName: 'run_command', target, args: { command: 'npm test' } }, signal())
      const id2 = await waitForPending(log, before2)
      log.append('approval/decision', { requestId: id2, decision: 'allow', scope: 'session' })
      const r2 = await p2
      assert(r2 === 'allow', 'session allow 应返回 allow')
      assert(hasSessionApproval(log.state, target), '本会话总是允许应能从日志里推导出来')
      const eventsBefore3 = log.all().length
      const r3 = await requestApprovalOnLog(log, { toolName: 'run_command', target, args: { command: 'npm test' } }, signal())
      const eventsAfter3 = log.all().length
      assert(r3 === 'allow' && eventsAfter3 === eventsBefore3, '同 target 的会话级批准不应再产生审批请求')

      // 2c. deny
      const before4 = pendingIds(log)
      const p4 = requestApprovalOnLog(log, { toolName: 'run_command', target: 'run_command: rm -rf', args: {} }, signal())
      const id4 = await waitForPending(log, before4)
      log.append('approval/decision', { requestId: id4, decision: 'deny', scope: 'once' })
      const r4 = await p4
      assert(r4 === 'deny', 'deny 应返回 deny')

      // 2d. 取消 → 拒绝 + 补一条决定事件
      const controller = new AbortController()
      const before5 = pendingIds(log)
      const p5 = requestApprovalOnLog(log, { toolName: 'run_command', target: 'run_command: long', args: {} }, controller.signal)
      const id5 = await waitForPending(log, before5)
      controller.abort(new Error('取消'))
      const r5 = await p5
      assert(r5 === 'deny', '取消时应按拒绝收口')
      assert(log.state.approvals[id5]?.decision === 'deny', '取消后应补上 deny 决定')

      record(
        '2. 审批：日志驱动、允许/拒绝/本会话总是允许/取消都收敛',
        true,
        [
          'approval/request → 直到 approval/decision 落盘才继续',
          'scope=session 的 allow 能从日志推出，之后同 target 直接放行',
          '拒绝与取消都按 fail-closed 处理，并补决定事件',
        ],
      )

      assert(toolNeedsApproval('run_command', 'workspace-write'), '可写模式下命令应需要审批')
      assert(!toolNeedsApproval('run_command', 'danger-full-access'), '完全权限下不该再审批')
      record('3. 审批策略：只有可写模式下的 run_command 需要批准', true, [
        'workspace-write → ask；danger-full-access → 直接运行；只读模式由工具自身拒绝',
      ])
      await store.closeAll()
    }

    /* ------------------------------------------------------- 4. 工具角色边界 */
    {
      const ctx = {
        workspace,
        mode: 'workspace-write' as const,
        signal: signal(),
        defaultTimeoutMs: 5000,
        audience: 'master' as const,
      }
      const denied = await runTool('run_command', { command: 'echo hi' }, ctx)
      const history = await runTool('read_history', { fromSeq: 1, toSeq: 2 }, ctx)
      record(
        '4. 工具注册表：主控不能借道调用 worker 工具',
        denied.isError && denied.code === 'TOOL_UNKNOWN',
        [`run_command（audience=worker）被主控调用 → ${String(denied.code)}`],
      )
      assert(denied.isError && denied.code === 'TOOL_UNKNOWN', '主控不应能调用 run_command')
      record(
        '5. read_history 工具接线：没有历史访问器时返回明确错误',
        history.isError && history.code === 'HISTORY_UNAVAILABLE',
        [`read_history（无 history ctx）→ ${String(history.code)}`],
      )
      assert(history.isError && history.code === 'HISTORY_UNAVAILABLE', '缺少 history 访问器应报 HISTORY_UNAVAILABLE')
    }

    /* ------------------------------------------------------- 6. 目录浏览器 */
    {
      const listed = await listWorkspaceDirectory(workspace, '.')
      const outside = await listWorkspaceDirectory(workspace, '..')
      const isDir = await listWorkspaceDirectory(workspace, 'AGENTS.md')
      assert(listed.ok, '列目录失败')
      const names = listed.value.entries.map((entry) => `${entry.type}:${entry.name}`)
      record(
        '6. 目录浏览器：工作区内可列，越界/指向文件均拒绝',
        names[0] === 'dir:src' && names.includes('file:AGENTS.md') && !outside.ok && !isDir.ok,
        [
          `根目录条目（目录在前）：${names.join(', ')}`,
          `.. → ${outside.ok ? '意外允许' : outside.code}`,
          `AGENTS.md → ${isDir.ok ? '意外允许' : isDir.code}`,
        ],
      )
      assert(!outside.ok, '越界目录不应被列出')
    }

    /* ------------------------------------------- 7. turn 主循环里的审批门 */
    {
      const store = await openStore(join(root, 'home-turn'))
      async function runTurnTest(
        decision: 'allow' | 'deny',
      ): Promise<{
        resultReason: string
        toolText: string
        toolCode: string | null
        calls: number
      }> {
        const log = await store.create(`审批回合-${decision}`, workspace, 'test-model')
        log.append('sandbox/mode', { mode: 'workspace-write' })
        log.append('user/message', { text: '跑 echo', mode: 'send' })
        let calls = 0
        const stream = async function* (_request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
          calls += 1
          if (calls === 1) {
            yield {
              kind: 'tool-call',
              call: {
                id: 'c1',
                name: 'run_command',
                args: { command: 'echo approved-ok' },
                rawArgs: '{"command":"echo approved-ok"}',
              },
            }
            yield { kind: 'done', reason: 'tool_calls' }
            return
          }
          yield { kind: 'text', text: '命令已处理。' }
          yield { kind: 'done', reason: 'stop' }
        }
        const handle = startTurn({
          log,
          model: 'test-model',
          workspace,
          apiKey: () => 'test-key',
          systemPrompt: 'test',
          tools: toolSpecs('worker'),
          audience: 'worker',
          approval: (input, sig) => requestApprovalOnLog(log, input, sig),
          stream,
        })
        const before = pendingIds(log)
        const id = await waitForPending(log, before)
        log.append('approval/decision', { requestId: id, decision, scope: 'once' })
        const result = await handle.finished()
        const toolEvent = log
          .all()
          .filter((event) => event.type === 'tool/result')
          .at(-1) as
          | {
              data?: {
                isError?: boolean
                code?: string | null
                blocks?: readonly { text?: string }[]
              }
            }
          | undefined
        const toolText = (toolEvent?.data?.blocks ?? []).map((block) => block.text ?? '').join('')
        return {
          resultReason: result.reason,
          toolText,
          toolCode: toolEvent?.data?.code ?? null,
          calls,
        }
      }

      const allowed = await runTurnTest('allow')
      const denied = await runTurnTest('deny')
      record(
        '7. turn 主循环：审批允许才执行命令，拒绝返回 APPROVAL_DENIED',
        allowed.calls === 2 &&
          allowed.resultReason === 'stop' &&
          allowed.toolText.includes('approved-ok') &&
          allowed.toolCode === null &&
          denied.calls === 2 &&
          denied.resultReason === 'stop' &&
          denied.toolCode === 'APPROVAL_DENIED' &&
          denied.toolText.includes('用户拒绝'),
        [
          `允许：模型步数 ${allowed.calls}，命令已执行，tool/result.code = ${String(allowed.toolCode)}`,
          `拒绝：模型步数 ${denied.calls}，命令未执行，tool/result.code = ${String(denied.toolCode)}`,
        ],
      )
      assert(
        allowed.toolCode === null && allowed.toolText.includes('approved-ok'),
        '审批允许后命令应执行',
      )
      assert(
        denied.toolCode === 'APPROVAL_DENIED' &&
          denied.toolText.includes('用户拒绝') &&
          !denied.toolText.includes('退出码'),
        '审批拒绝后命令不应执行',
      )
      await store.closeAll()
    }

    /* ------------------------------------------- 8. AGENTS.md 进模型消息 */
    {
      const store = await openStore(join(root, 'home-instructions'))
      const log = await store.create('指令注入', workspace, 'test-model')
      log.append('user/message', { text: '你好', mode: 'send' })
      const holder: { request: ModelRequest | null } = { request: null }
      const handle = startTurn({
        log,
        model: 'test-model',
        workspace,
        agentHome,
        apiKey: () => 'test-key',
        systemPrompt: 'CONST_SYSTEM_PROMPT',
        tools: [],
        audience: 'master',
        stream: async function* (request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
          holder.request = request
          yield { kind: 'text', text: '好的' }
          yield { kind: 'done', reason: 'stop' }
        },
      })
      const result = await handle.finished()
      const messages = holder.request?.messages ?? []
      const project = messages.some(
        (message) => message.role === 'system' && message.content.includes('项目约定：运行 npm test 验证'),
      )
      const global = messages.some(
        (message) => message.role === 'system' && message.content.includes('全局约定：用中文回答'),
      )
      record(
        '8. turn 把 AGENTS.md 作为 system 消息注入，常量系统提示保持不变',
        result.reason === 'stop' &&
          project &&
          global &&
          messages[0]?.role === 'system' &&
          messages[0]?.content === 'CONST_SYSTEM_PROMPT',
        [
          `模型请求共 ${messages.length} 条消息，AGENTS.md 以单独 system 消息出现`,
          '第一条仍是常量系统提示（前缀缓存不受影响）',
        ],
      )
      assert(project && global, '模型请求里没有找到 AGENTS.md 内容')
      await store.closeAll()
    }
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
