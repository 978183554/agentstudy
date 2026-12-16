/**
 * 多 Agent 编排器（ORCHESTRATION-DESIGN.md 的实现）。
 *
 * 职责：
 *   - 接收主控 Agent 的 spawn_task / wait_tasks / list_tasks；
 *   - 为每个任务创建 git worktree 和独立的子会话（SessionLog）；
 *   - 子 Agent 结束后，计算补丁、跑确定性校验、通过则把补丁应用到主工作区；
 *   - 所有状态变化写成 `task/*` 事件追加进主会话日志（唯一的真相源）。
 *
 * 它**自己不做任何模型推理**：worker 的推理由子会话的 turn 完成（startTurn），
 * 校验由 verify.ts 用代码/命令完成。
 */

import { mkdir } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { SessionLog } from '../session/log.ts'
import type { SessionStore } from '../session/store.ts'
import type {
  AgentAssumptionData,
  AgentEvidenceData,
  AgentResultData,
  TaskAcceptanceData,
  TaskStatus,
} from '../session/types.ts'
import type { TaskView } from '../session/projection.ts'
import { WORKER_SYSTEM_PROMPT } from '../prompt/system.ts'
import { requestApprovalOnLog } from '../policy/approval.ts'
import { toolSpecs } from '../tools/index.ts'
import { fail, ok, type OrchestratorApi, type ToolResult } from '../tools/types.ts'
import { startTurn } from './turn.ts'
import { verifyTask } from './verify.ts'
import {
  headCommit,
  isGitWorkTree,
  patchApply,
  worktreeAdd,
  worktreeDiff,
  worktreeRemove,
} from './worktree.ts'

// ---------------------------------------------------------------------------
// 对外类型
// ---------------------------------------------------------------------------

export interface WorkerRunInput {
  readonly taskId: string
  readonly goal: string
  readonly writeSet: readonly string[]
  readonly acceptance: TaskAcceptanceData | null
  readonly worktree: string
  readonly childLog: SessionLog
  readonly signal: AbortSignal
}

export interface WorkerRunOutput {
  readonly reason: string
  readonly text: string
}

export type WorkerRunner = (input: WorkerRunInput) => Promise<WorkerRunOutput>

export interface OrchestratorDeps {
  readonly store: SessionStore
  readonly masterLog: SessionLog
  readonly masterWorkspace: string
  /** worktree 的父目录（通常在 store.root/worktrees 下） */
  readonly worktreesRoot: string
  readonly model: () => string
  readonly apiKey: () => string | null
  /** 测试接缝：不传就用真实的 startTurn 跑子 Agent */
  readonly workerRunner?: WorkerRunner
  readonly toolTimeoutMs?: number
}

interface RunningTask {
  readonly taskId: string
  readonly writeSet: readonly string[]
  readonly promise: Promise<void>
  readonly controller: AbortController
}

interface ExecTask {
  readonly taskId: string
  readonly goal: string
  readonly writeSet: readonly string[]
  readonly acceptance: TaskAcceptanceData | null
  readonly baseCommit: string
  readonly worktree: string
  readonly childLog: SessionLog
  readonly controller: AbortController
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'DONE',
  'FAILED',
  'STALE',
  'NEED_HUMAN',
  'CANCELLED',
  'UNKNOWN',
])

const WAIT_POLL_MS = 100
const DEFAULT_WAIT_TIMEOUT_MS = 600_000
const MAX_WAIT_TIMEOUT_MS = 1_800_000

export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  return new Orchestrator(deps)
}

export class Orchestrator implements OrchestratorApi {
  private readonly deps: OrchestratorDeps
  private readonly running = new Map<string, RunningTask>()

  constructor(deps: OrchestratorDeps) {
    this.deps = deps
    this.reconcile()
  }

  /**
   * 编排器创建时（= 进程启动后第一次使用这个主会话）对账：
   * 上一次进程留下的、还没有走到终态的任务标为 UNKNOWN，**不自动重试**。
   */
  private reconcile(): void {
    for (const task of Object.values(this.deps.masterLog.state.tasks)) {
      if (TERMINAL.has(task.status)) continue
      this.deps.masterLog.append('task/close', {
        taskId: task.taskId,
        status: 'UNKNOWN',
        reason: '进程重启，上次运行状态未知，不会自动重试',
      })
    }
    // 上次进程留下的待批请求已经没有执行者了：按拒绝收口（AGENTS.md 硬约束 6）。
    for (const approval of Object.values(this.deps.masterLog.state.approvals)) {
      if (approval.decision !== null) continue
      this.deps.masterLog.append('approval/decision', {
        requestId: approval.requestId,
        decision: 'deny',
        scope: 'once',
      })
    }
  }

  // -------------------------------------------------------------------------
  // OrchestratorApi：给工具层调用的入口
  // -------------------------------------------------------------------------

  async spawnTask(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const goal = typeof args['goal'] === 'string' ? args['goal'].trim() : ''
    if (goal.length === 0) return fail('ARGS_INVALID', '`goal` 不能为空。')

    if (!Array.isArray(args['writeSet'])) {
      return fail('ARGS_INVALID', '`writeSet` 必须是字符串数组。')
    }
    const writeSet: string[] = []
    for (const item of args['writeSet']) {
      if (typeof item !== 'string') {
        return fail('ARGS_INVALID', '`writeSet` 的每一项都必须是字符串。')
      }
      const normalized = normalizeRelPath(item)
      if (normalized === null) {
        return fail(
          'ARGS_INVALID',
          `writeSet 里的路径不合法（必须是相对工作区、不能含 ..）：${item}`,
        )
      }
      if (!writeSet.includes(normalized)) writeSet.push(normalized)
    }
    if (writeSet.length === 0) return fail('ARGS_INVALID', '`writeSet` 不能为空。')

    const acceptance = parseAcceptance(args['acceptance'])
    if (!acceptance.ok) return fail('ARGS_INVALID', acceptance.message)

    if (signal.aborted) return fail('TASK_FAILED', '任务还没开始就被取消了。')

    const mode = this.deps.masterLog.state.sandboxMode
    if (mode === null || mode === 'read-only') {
      return fail(
        'TASK_FAILED',
        '当前会话处于只读模式，不能派发会改文件的任务。请先把权限模式切到「可写工作区」。',
      )
    }

    if (this.deps.workerRunner === undefined && this.deps.apiKey() === null) {
      return fail('TASK_FAILED', '还没有配置 API key，子 Agent 无法运行。请先在设置里填写 API key。')
    }

    // 写集相交：拒绝并发（主控需要先 wait_tasks 或换不重叠的写集）
    for (const task of this.running.values()) {
      const overlap = writeSet.filter((path) => task.writeSet.includes(path))
      if (overlap.length > 0) {
        return fail(
          'TASK_CONFLICT',
          `写集与正在运行的任务 ${task.taskId} 相交：${overlap.join('、')}。` +
            '先 wait_tasks 等它结束，或者拆成不重叠的写集。',
        )
      }
    }

    const repository = await isGitWorkTree(this.deps.masterWorkspace)
    if (!repository.ok) return fail('TASK_FAILED', repository.detail)

    const base = await headCommit(this.deps.masterWorkspace)
    if (!base.ok) return fail('TASK_FAILED', base.detail)

    const taskId = this.nextTaskId()
    this.deps.masterLog.append('task/create', {
      taskId,
      goal,
      writeSet,
      acceptance: acceptance.value,
      baseCommit: base.value,
    })

    const worktreePath = join(
      this.deps.worktreesRoot,
      this.deps.masterLog.sessionId,
      `${taskId}-${randomBytes(2).toString('hex')}`,
    )
    try {
      await mkdir(dirname(worktreePath), { recursive: true })
    } catch (err) {
      this.closeTask(taskId, 'FAILED', `创建 worktree 父目录失败：${messageOf(err)}`)
      return fail('TASK_FAILED', `创建 worktree 父目录失败：${messageOf(err)}`)
    }

    const added = await worktreeAdd(this.deps.masterWorkspace, worktreePath, base.value)
    if (!added.ok) {
      this.closeTask(taskId, 'FAILED', `创建 worktree 失败：${added.detail}`)
      return fail('TASK_FAILED', `创建 worktree 失败：${added.detail}`)
    }

    let childLog: SessionLog
    try {
      // 子会话记在主工作区名下（侧栏按工作区分组时不会多出一堆 worktree 路径）；
      // 它的 turn 实际运行在 worktree 里（startTurn 显式传 workspace = worktree）。
      childLog = await this.deps.store.create(`子任务 ${taskId}`, this.deps.masterWorkspace, this.deps.model())
    } catch (err) {
      await worktreeRemove(this.deps.masterWorkspace, worktreePath).catch(() => undefined)
      this.closeTask(taskId, 'FAILED', `创建子会话失败：${messageOf(err)}`)
      return fail('TASK_FAILED', `创建子会话失败：${messageOf(err)}`)
    }
    // 子 Agent 的工作区就是它自己的 worktree；给子会话显式开启可写，但范围仍受 worktree 边界约束
    // 子 Agent 的权限跟主控一致：可写工作区下命令需要审批（审批请求会出现在主会话界面），
    // 完全权限下不再打扰用户。子 Agent 的文件边界仍是它自己的 worktree。
    childLog.append('sandbox/mode', { mode })

    this.deps.masterLog.append('task/dispatch', {
      taskId,
      childSessionId: childLog.sessionId,
      worktree: worktreePath,
    })

    const controller = new AbortController()
    const onAbort = (): void => controller.abort(signal.reason)
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })

    const exec: ExecTask = {
      taskId,
      goal,
      writeSet,
      acceptance: acceptance.value,
      baseCommit: base.value,
      worktree: worktreePath,
      childLog,
      controller,
    }
    const promise = this.executeTask(exec).finally(() => {
      this.running.delete(taskId)
      signal.removeEventListener('abort', onAbort)
    })
    this.running.set(taskId, { taskId, writeSet, promise, controller })

    return ok(
      JSON.stringify({
        taskId,
        status: 'RUNNING',
        worktree: worktreePath,
        childSessionId: childLog.sessionId,
        hint: '用 wait_tasks 等待结果（可传 taskIds），或继续派发其他任务。',
      }),
    )
  }

  async waitTasks(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    let ids: string[] | null = null
    if (args['taskIds'] !== undefined) {
      if (!Array.isArray(args['taskIds'])) {
        return fail('ARGS_INVALID', '`taskIds` 必须是字符串数组。')
      }
      const parsed: string[] = []
      for (const item of args['taskIds']) {
        if (typeof item !== 'string' || item.trim().length === 0) {
          return fail('ARGS_INVALID', '`taskIds` 的每一项都必须是非空字符串。')
        }
        parsed.push(item.trim())
      }
      ids = parsed
    }

    let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS
    const rawTimeout = args['timeoutMs']
    if (rawTimeout !== undefined && rawTimeout !== null) {
      if (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout)) {
        return fail('ARGS_INVALID', '`timeoutMs` 必须是数字。')
      }
      timeoutMs = Math.min(Math.max(Math.trunc(rawTimeout), 1000), MAX_WAIT_TIMEOUT_MS)
    }

    const initial = this.deps.masterLog.state.tasks
    if (ids !== null) {
      for (const id of ids) {
        if (initial[id] === undefined) {
          return fail('TASK_NOT_FOUND', `没有这个任务：${id}`)
        }
      }
    }

    const deadline = Date.now() + timeoutMs
    for (;;) {
      const tasks = this.deps.masterLog.state.tasks
      const targets = ids ?? Object.keys(tasks)
      const pending = targets.filter((id) => {
        const task = tasks[id]
        return task !== undefined && !TERMINAL.has(task.status)
      })
      if (pending.length === 0) {
        return ok(
          JSON.stringify({
            tasks: targets
              .map((id) => tasks[id])
              .filter((task): task is TaskView => task !== undefined)
              .map(summarizeTask),
          }),
        )
      }
      if (signal.aborted) return fail('TASK_FAILED', '等待任务时被取消。')
      if (Date.now() >= deadline) {
        return ok(
          JSON.stringify({
            timedOut: true,
            tasks: targets
              .map((id) => tasks[id])
              .filter((task): task is TaskView => task !== undefined)
              .map(summarizeTask),
          }),
        )
      }
      await sleep(WAIT_POLL_MS)
    }
  }

  listTasks(): ToolResult {
    const tasks = Object.values(this.deps.masterLog.state.tasks)
    return ok(JSON.stringify({ tasks: tasks.map(summarizeTask) }))
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  private closeTask(taskId: string, status: TaskStatus, reason: string): void {
    this.deps.masterLog.append('task/close', { taskId, status, reason })
  }

  private nextTaskId(): string {
    for (let i = 1; ; i += 1) {
      const id = `task-${String(i).padStart(3, '0')}`
      if (this.deps.masterLog.state.tasks[id] === undefined) return id
    }
  }

  private async executeTask(task: ExecTask): Promise<void> {
    const { taskId, goal, writeSet, acceptance, baseCommit, worktree, childLog, controller } = task
    try {
      const output = await this.runWorker({
        taskId,
        goal,
        writeSet,
        acceptance,
        worktree,
        childLog,
        signal: controller.signal,
      })

      if (controller.signal.aborted || output.reason === 'aborted') {
        this.closeTask(taskId, 'CANCELLED', '子任务被取消（未完成）。')
        return
      }

      const diff = await worktreeDiff(worktree)
      if (!diff.ok) {
        this.closeTask(taskId, 'FAILED', `读取子任务改动失败：${diff.detail}`)
        return
      }

      const finalText = lastAssistantText(childLog) || output.text
      const parsed = parseWorkerResult(finalText)
      const result: AgentResultData = {
        taskId,
        status: output.reason === 'stop' ? 'DONE' : 'FAILED',
        conclusion: parsed?.conclusion ?? clip(finalText.trim(), 4000) ?? '(子任务没有给出结论)',
        evidence: parsed?.evidence ?? [],
        patch: diff.value.patch,
        assumptions: parsed?.assumptions ?? [],
      }
      this.deps.masterLog.append('task/result', result)

      const verdict = await verifyTask({
        taskId,
        writeSet,
        acceptance,
        baseCommit,
        result,
        changedFiles: diff.value.files,
        worktree,
        workspace: this.deps.masterWorkspace,
        signal: controller.signal,
      })
      this.deps.masterLog.append('task/verdict', verdict)

      if (verdict.verdict === 'PASS') {
        const applied = await patchApply(this.deps.masterWorkspace, result.patch)
        this.deps.masterLog.append('task/apply', {
          taskId,
          applied: applied.ok,
          detail: applied.detail,
        })
        if (applied.ok) {
          this.closeTask(taskId, 'DONE', '校验通过，补丁已应用')
        } else {
          this.closeTask(taskId, 'FAILED', `补丁应用失败：${applied.detail}`)
        }
        return
      }

      const status: TaskStatus =
        verdict.verdict === 'STALE'
          ? 'STALE'
          : verdict.verdict === 'NEED_HUMAN'
            ? 'NEED_HUMAN'
            : 'FAILED'
      this.closeTask(taskId, status, verdict.reasons.join('；') || verdict.verdict)
    } catch (err) {
      if (controller.signal.aborted) {
        this.closeTask(taskId, 'CANCELLED', '子任务被取消（未完成）。')
      } else {
        this.closeTask(taskId, 'FAILED', `编排器内部错误：${messageOf(err)}`)
      }
    } finally {
      // 任务已走到终态：worktree 的用途结束（补丁已经写进 task/result 事件，可供审计）。
      // 失败/取消也清理，避免磁盘无限积累；需要排查时可以按 patch 重新应用。
      await worktreeRemove(this.deps.masterWorkspace, worktree).catch(() => undefined)
    }
  }

  private async runWorker(input: WorkerRunInput): Promise<WorkerRunOutput> {
    if (this.deps.workerRunner !== undefined) {
      return await this.deps.workerRunner(input)
    }

    input.childLog.append('user/message', { text: buildWorkerMessage(input), mode: 'send' })
    const handle = startTurn({
      log: input.childLog,
      model: this.deps.model(),
      workspace: input.worktree,
      apiKey: () => this.deps.apiKey(),
      systemPrompt: WORKER_SYSTEM_PROMPT,
      tools: toolSpecs('worker'),
      audience: 'worker',
      agentHome: this.deps.store.root,
      approval: (request, signal) => requestApprovalOnLog(this.deps.masterLog, request, signal),
      ...(this.deps.toolTimeoutMs === undefined ? {} : { toolTimeoutMs: this.deps.toolTimeoutMs }),
    })
    const onAbort = (): void => handle.abort('主控已取消')
    if (input.signal.aborted) handle.abort('主控已取消')
    else input.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await handle.finished()
      return { reason: result.reason, text: result.text }
    } finally {
      input.signal.removeEventListener('abort', onAbort)
    }
  }
}

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface ParsedWorkerResult {
  readonly conclusion: string
  readonly evidence: readonly AgentEvidenceData[]
  readonly assumptions: readonly AgentAssumptionData[]
}

function parseWorkerResult(text: string): ParsedWorkerResult | null {
  const candidates: string[] = []
  const trimmed = text.trim()
  if (trimmed.length > 0) candidates.push(trimmed)
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fence?.[1] !== undefined) candidates.push(fence[1].trim())
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1))

  for (const candidate of candidates) {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
    const record = parsed as Record<string, unknown>
    const conclusion = typeof record['conclusion'] === 'string' ? record['conclusion'].trim() : ''
    if (conclusion.length === 0) continue

    const evidence: AgentEvidenceData[] = []
    const rawEvidence = record['evidence']
    if (Array.isArray(rawEvidence)) {
      for (const item of rawEvidence.slice(0, 50)) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
        const e = item as Record<string, unknown>
        if (e['kind'] === 'command' && typeof e['command'] === 'string') {
          const out = typeof e['output'] === 'string' ? clip(e['output'], 1000) : null
          evidence.push({
            kind: 'command',
            command: e['command'],
            ...(typeof e['exitCode'] === 'number' ? { exitCode: e['exitCode'] } : {}),
            ...(out === null ? {} : { output: out }),
          })
        } else if (e['kind'] === 'file' && typeof e['path'] === 'string') {
          evidence.push({
            kind: 'file',
            path: e['path'],
            ...(typeof e['line'] === 'number' ? { line: e['line'] } : {}),
          })
        } else if (e['kind'] === 'text' && typeof e['text'] === 'string') {
          evidence.push({ kind: 'text', text: clip(e['text'], 1000) ?? '' })
        }
      }
    }

    const assumptions: AgentAssumptionData[] = []
    const rawAssumptions = record['assumptions']
    if (Array.isArray(rawAssumptions)) {
      for (const item of rawAssumptions.slice(0, 100)) {
        let path: string | null = null
        if (typeof item === 'string') path = item
        else if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
          const rawPath = (item as Record<string, unknown>)['path']
          if (typeof rawPath === 'string') path = rawPath
        }
        if (path === null) continue
        const normalized = normalizeRelPath(path)
        if (normalized === null) continue
        if (!assumptions.some((assumption) => assumption.path === normalized)) {
          assumptions.push({ path: normalized })
        }
      }
    }

    return { conclusion: clip(conclusion, 4000) ?? conclusion, evidence, assumptions }
  }
  return null
}

function lastAssistantText(log: SessionLog): string {
  const messages = log.state.messages
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message === undefined) continue
    if (message.role !== 'assistant') continue
    const text = message.blocks
      .filter((block) => block.kind === 'text')
      .map((block) => block.text)
      .join('')
    if (text.trim().length > 0) return text
  }
  return ''
}

function buildWorkerMessage(input: WorkerRunInput): string {
  const lines = [
    `任务 ${input.taskId}`,
    '',
    `目标：${input.goal}`,
    `允许修改的文件（writeSet）：${input.writeSet.join('、')}`,
    input.acceptance === null
      ? '验收命令：未指定。'
      : `验收命令：${input.acceptance.command}（期望退出码 ${String(input.acceptance.expectExit)}）`,
    '',
    '完成后，按系统要求只输出一个 JSON 对象，不要加其他文字。',
  ]
  return lines.join('\n')
}

function summarizeTask(task: TaskView): Record<string, unknown> {
  return {
    taskId: task.taskId,
    status: task.status,
    goal: task.goal,
    writeSet: task.writeSet,
    conclusion: task.result === null ? null : clip(task.result.conclusion, 2000),
    verdict:
      task.verdict === null
        ? null
        : {
            verdict: task.verdict.verdict,
            reasons: task.verdict.reasons,
            checks: task.verdict.checks,
          },
    applied: task.applied,
    reason: task.reason,
    childSessionId: task.childSessionId,
    worktree: task.worktree,
  }
}

function parseAcceptance(
  raw: unknown,
): { readonly ok: true; readonly value: TaskAcceptanceData | null } | { readonly ok: false; readonly message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: '`acceptance` 必须是对象 { command, expectExit? }。' }
  }
  const record = raw as Record<string, unknown>
  const command = record['command']
  if (typeof command !== 'string' || command.trim().length === 0) {
    return { ok: false, message: '`acceptance.command` 必须是非空字符串。' }
  }
  let expectExit = 0
  const rawExit = record['expectExit']
  if (rawExit !== undefined && rawExit !== null) {
    if (typeof rawExit !== 'number' || !Number.isInteger(rawExit)) {
      return { ok: false, message: '`acceptance.expectExit` 必须是整数。' }
    }
    expectExit = rawExit
  }
  return { ok: true, value: { command: command.trim(), expectExit } }
}

function normalizeRelPath(raw: string): string | null {
  let path = raw.trim().replace(/\\/g, '/')
  while (path.startsWith('./')) path = path.slice(2)
  if (path.length === 0) return null
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null
  const parts = path.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  return path
}

function clip(text: string, maxChars: number): string | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars)}…（已截断，原长 ${String(trimmed.length)} 字符）`
}
