/**
 * 多 Agent 编排系统验收（ORCHESTRATION-DESIGN.md）。
 *
 * 绝大多数数据不对模型：用假 worker（直接改 worktree 文件、返回结构化文本）跑完整条流水线，
 * 验证 worktree 隔离、写集检查、陈旧依赖检查、验收命令、补丁应用、任务账本与恢复。
 *
 * 用法：node scripts/verify-orchestration.ts
 */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fold } from '../src/session/projection.ts'
import { openStore } from '../src/session/store.ts'
import {
  createOrchestrator,
  type WorkerRunInput,
  type WorkerRunOutput,
  type Orchestrator,
} from '../src/orchestrate/orchestrator.ts'
import { git } from '../src/orchestrate/worktree.ts'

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

type Behavior = (input: WorkerRunInput) => Promise<WorkerRunOutput>

async function setupRepo(root: string): Promise<string> {
  const repo = join(root, 'repo')
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(
    join(repo, 'check.mjs'),
    [
      "import { readFileSync } from 'node:fs'",
      'const [, , file, token] = process.argv',
      "const text = readFileSync(file, 'utf8')",
      'process.exit(text.includes(token) ? 0 : 1)',
      '',
    ].join('\n'),
  )
  const files: Record<string, string> = {
    'a': 'A1',
    'b': 'B1',
    'c': 'C1',
    'd': 'D1',
    'e': 'E1',
    'f': 'F1',
    'h': 'H1',
  }
  for (const [name, token] of Object.entries(files)) {
    await writeFile(join(repo, 'src', `${name}.ts`), `export const ${name} = '${token}'\n`)
  }
  await git(repo, ['init'])
  await git(repo, ['config', 'user.email', 'verify@example.com'])
  await git(repo, ['config', 'user.name', 'verify'])
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '-m', 'init'])
  return repo
}

async function spawnAndWait(
  orchestrator: Orchestrator,
  args: Record<string, unknown>,
): Promise<{ taskId: string; task: Record<string, unknown>; spawnError: boolean; code: string | null }> {
  const res = await orchestrator.spawnTask(args, signal())
  if (res.isError) {
    return { taskId: '', task: {}, spawnError: true, code: res.code }
  }
  const payload = JSON.parse(res.text) as { taskId: string }
  const waited = await orchestrator.waitTasks({ taskIds: [payload.taskId], timeoutMs: 60_000 }, signal())
  assert(!waited.isError, `wait_tasks 失败：${waited.text}`)
  const summary = JSON.parse(waited.text) as { tasks: Record<string, unknown>[] }
  const task = summary.tasks.find((item) => item['taskId'] === payload.taskId)
  assert(task !== undefined, 'wait_tasks 没有返回任务')
  return { taskId: payload.taskId, task, spawnError: false, code: null }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'agent-verify-orch-'))
  process.stdout.write(`\n多 Agent 编排验收（临时目录 ${root}）\n\n`)

  try {
    const repo = await setupRepo(root)
    const store = await openStore(join(root, 'home'))
    const master = await store.create('master', repo, 'test-model')
    master.append('sandbox/mode', { mode: 'workspace-write' })

    let behavior: Behavior = async () => {
      throw new Error('未设置 worker 行为')
    }
    const orchestrator = createOrchestrator({
      store,
      masterLog: master,
      masterWorkspace: repo,
      worktreesRoot: join(store.root, 'worktrees'),
      model: () => 'test-model',
      apiKey: () => null,
      workerRunner: (input) => behavior(input),
    })

    /* ---------------------------------------------------------------- 1 */
    {
      behavior = async (input) => {
        await writeFile(join(input.worktree, 'src/a.ts'), "export const a = 'A2'\n")
        return {
          reason: 'stop',
          text: JSON.stringify({
            conclusion: '把 a 改成 A2',
            evidence: [{ kind: 'command', command: 'node check.mjs src/a.ts A2', exitCode: 0 }],
            assumptions: [],
          }),
        }
      }
      const messagesBefore = master.state.messages.length
      const { task } = await spawnAndWait(orchestrator, {
        goal: '把 src/a.ts 的 a 改成 A2',
        writeSet: ['src/a.ts'],
        acceptance: { command: 'node check.mjs src/a.ts A2', expectExit: 0 },
      })
      const applied = await readFile(join(repo, 'src/a.ts'), 'utf8')
      const events = master.all()
      const types = events.map((event) => event.type)
      record('1. 成功任务：worktree 隔离 → 校验 → 应用 → 完成', task['status'] === 'DONE' && applied.includes('A2'), [
        `task.status = ${String(task['status'])}，主工作区 src/a.ts 已包含 A2`,
        `事件序列包含 task/create → dispatch → result → verdict → apply → close：${types.filter((t) => t.startsWith('task/')).join(' / ')}`,
        `任务事件没有进入模型消息序列（消息数 ${messagesBefore} → ${master.state.messages.length}）`,
      ])
      assert(applied.includes('A2'), '主工作区没有拿到子任务改动')
      assert(types.includes('task/verdict') && types.includes('task/apply'), '缺少 task/verdict 或 task/apply 事件')
      assert(master.state.messages.length === messagesBefore, '任务事件不应进入模型消息序列')
    }

    /* ---------------------------------------------------------------- 2 */
    {
      behavior = async (input) => {
        await writeFile(join(input.worktree, 'src/b.ts'), "export const b = 'B2'\n")
        await writeFile(join(input.worktree, 'src/c.ts'), "export const c = 'C2'\n")
        return { reason: 'stop', text: JSON.stringify({ conclusion: '改了 b 和 c' }) }
      }
      const { task } = await spawnAndWait(orchestrator, {
        goal: '改 b（但故意越界改 c）',
        writeSet: ['src/b.ts'],
        acceptance: { command: 'node check.mjs src/b.ts B2', expectExit: 0 },
      })
      const b = await readFile(join(repo, 'src/b.ts'), 'utf8')
      const c = await readFile(join(repo, 'src/c.ts'), 'utf8')
      const verdict = task['verdict'] as { verdict?: string; checks?: { name: string; result: string }[] } | null
      const writeSetCheck = verdict?.checks?.find((check) => check.name === 'write-set-respected')
      record(
        '2. 写集越界：被校验拒绝，不应用',
        task['status'] === 'FAILED' && verdict?.verdict === 'FAIL' && writeSetCheck?.result === 'FAIL' && b.includes('B1') && c.includes('C1'),
        [
          `verdict = ${String(verdict?.verdict)}，status = ${String(task['status'])}`,
          `write-set-respected = ${String(writeSetCheck?.result)}`,
          '主工作区 b/c 保持原样（B1/C1）',
        ],
      )
      assert(b.includes('B1') && c.includes('C1'), '越界改动不应该应用到主工作区')
    }

    /* ---------------------------------------------------------------- 3 */
    {
      behavior = async (input) => {
        await writeFile(join(input.worktree, 'src/d.ts'), "export const d = 'D2'\n")
        // 模拟外部在任务期间改了主工作区的依赖文件
        await writeFile(join(repo, 'src/e.ts'), "export const e = 'E1'\n// changed externally\n")
        return {
          reason: 'stop',
          text: JSON.stringify({ conclusion: '把 d 改成 D2', assumptions: [{ path: 'src/e.ts' }] }),
        }
      }
      const { task } = await spawnAndWait(orchestrator, {
        goal: '改 d，依赖 e',
        writeSet: ['src/d.ts'],
        acceptance: { command: 'node check.mjs src/d.ts D2', expectExit: 0 },
      })
      const d = await readFile(join(repo, 'src/d.ts'), 'utf8')
      const verdict = task['verdict'] as { verdict?: string } | null
      record(
        '3. 陈旧依赖：依赖文件任务期间变化 → STALE，不应用',
        task['status'] === 'STALE' && verdict?.verdict === 'STALE' && d.includes('D1'),
        [`verdict = ${String(verdict?.verdict)}，status = ${String(task['status'])}`, '主工作区 d 保持 D1'],
      )
      assert(d.includes('D1'), 'STALE 结果不应该被应用')
    }

    /* ---------------------------------------------------------------- 4 */
    {
      behavior = async (input) => {
        await writeFile(join(input.worktree, 'src/f.ts'), "export const f = 'F2'\n")
        return { reason: 'stop', text: JSON.stringify({ conclusion: '把 f 改成 F2' }) }
      }
      const { task } = await spawnAndWait(orchestrator, {
        goal: '改 f 但验收不通过',
        writeSet: ['src/f.ts'],
        acceptance: { command: 'node check.mjs src/f.ts SHOULD_NOT_EXIST', expectExit: 0 },
      })
      const f = await readFile(join(repo, 'src/f.ts'), 'utf8')
      const verdict = task['verdict'] as { verdict?: string; checks?: { name: string; result: string }[] } | null
      const acceptance = verdict?.checks?.find((check) => check.name === 'acceptance')
      record(
        '4. 验收命令失败：verdict FAIL，不应用',
        task['status'] === 'FAILED' && verdict?.verdict === 'FAIL' && acceptance?.result === 'FAIL' && f.includes('F1'),
        [`verdict = ${String(verdict?.verdict)}，acceptance = ${String(acceptance?.result)}`, '主工作区 f 保持 F1'],
      )
      assert(f.includes('F1'), '验收失败不应该应用补丁')
    }

    /* ---------------------------------------------------------------- 5 */
    {
      const releaseRef: { fn: (() => void) | null } = { fn: null }
      behavior = async (input) => {
        await new Promise<void>((resolve) => {
          releaseRef.fn = resolve
        })
        await writeFile(join(input.worktree, 'src/h.ts'), "export const h = 'H2'\n")
        return { reason: 'stop', text: JSON.stringify({ conclusion: 'h 改好' }) }
      }
      const first = await orchestrator.spawnTask(
        {
          goal: '改 h',
          writeSet: ['src/h.ts'],
          acceptance: { command: 'node check.mjs src/h.ts H2', expectExit: 0 },
        },
        signal(),
      )
      assert(!first.isError, '第一个任务不应该被拒绝')
      const second = await orchestrator.spawnTask(
        { goal: '也改 h', writeSet: ['src/h.ts'] },
        signal(),
      )
      record('5. 写集相交：第二个任务被拒绝（TASK_CONFLICT）', second.isError && second.code === 'TASK_CONFLICT', [
        `第二个任务返回 isError = ${String(second.isError)}, code = ${String(second.code)}`,
      ])
      assert(second.isError && second.code === 'TASK_CONFLICT', '写集相交应该被拒绝')
      releaseRef.fn?.()
      const firstId = (JSON.parse(first.text) as { taskId: string }).taskId
      await orchestrator.waitTasks({ taskIds: [firstId], timeoutMs: 60_000 }, signal())
    }

    /* ---------------------------------------------------------------- 6 */
    {
      const nonGit = join(root, 'not-a-repo')
      await mkdir(nonGit, { recursive: true })
      await writeFile(join(nonGit, 'note.txt'), 'hello\n')
      const log = await store.create('notgit', nonGit, 'test-model')
      log.append('sandbox/mode', { mode: 'workspace-write' })
      const orch = createOrchestrator({
        store,
        masterLog: log,
        masterWorkspace: nonGit,
        worktreesRoot: join(store.root, 'worktrees'),
        model: () => 'test-model',
        apiKey: () => null,
        workerRunner: async () => ({ reason: 'stop', text: '{}' }),
      })
      const res = await orch.spawnTask({ goal: 'x', writeSet: ['note.txt'] }, signal())
      record('6. 非 git 工作区：spawn_task 明确报错', res.isError && res.code === 'TASK_FAILED', [
        `code = ${String(res.code)}，message = ${res.text.slice(0, 120)}`,
      ])
      assert(res.isError && res.code === 'TASK_FAILED', '非 git 工作区应该拒绝派发')
    }

    /* ---------------------------------------------------------------- 7 */
    {
      const crash = await store.create('crash', repo, 'test-model')
      crash.append('task/create', {
        taskId: 'task-old',
        goal: '上次崩溃前没跑完的任务',
        writeSet: ['src/a.ts'],
        acceptance: null,
        baseCommit: 'deadbeef',
      })
      crash.append('task/dispatch', {
        taskId: 'task-old',
        childSessionId: 'child-old',
        worktree: '/tmp/does-not-matter',
      })
      const orch = createOrchestrator({
        store,
        masterLog: crash,
        masterWorkspace: repo,
        worktreesRoot: join(store.root, 'worktrees'),
        model: () => 'test-model',
        apiKey: () => null,
        workerRunner: async () => ({ reason: 'stop', text: '' }),
      })
      void orch
      const task = crash.state.tasks['task-old']
      const last = crash.all().at(-1)
      record(
        '7. 崩溃恢复：未完成任务标为 UNKNOWN，不自动重试',
        task?.status === 'UNKNOWN' && last?.type === 'task/close',
        [`task-old.status = ${String(task?.status)}`, `最后一条事件 = ${String(last?.type)}`],
      )
      assert(task?.status === 'UNKNOWN', '恢复后应标为 UNKNOWN')
    }

    /* ---------------------------------------------------------------- 8 */
    {
      const replayed = fold(master.all()).tasks
      const canon = (tasks: Record<string, unknown>): string => {
        const keys = Object.keys(tasks).sort()
        return JSON.stringify(keys.map((key) => [key, tasks[key]]))
      }
      record('8. 任务账本可由日志重放（fold 与运行态一致）', canon(replayed) === canon(master.state.tasks), [
        `任务数 ${Object.keys(replayed).length}，重放结果与运行态一致`,
      ])
      assert(canon(replayed) === canon(master.state.tasks), '投影与重放结果不一致')
    }

    /* ---------------------------------------------------------------- 9 */
    {
      const worktreeRoot = join(store.root, 'worktrees', master.sessionId)
      let leftover = 0
      try {
        const names = await import('node:fs/promises').then((fs) => fs.readdir(worktreeRoot))
        leftover = names.length
      } catch {
        leftover = 0
      }
      const doneTask = Object.values(master.state.tasks).find((task) => task.status === 'DONE')
      let worktreeGone = true
      if (doneTask?.worktree !== null && doneTask?.worktree !== undefined) {
        worktreeGone = await stat(doneTask.worktree).then(() => false).catch(() => true)
      }
      record('9. 完成任务的 worktree 已清理', leftover === 0 && worktreeGone, [
        `worktree 根目录剩余 ${leftover} 项；完成任务 worktree 已删除 = ${String(worktreeGone)}`,
      ])
    }

    /* ---------------------------------------------------------------- 10 */
    {
      const readOnlyLog = await store.create('readonly', repo, 'test-model')
      const orch = createOrchestrator({
        store,
        masterLog: readOnlyLog,
        masterWorkspace: repo,
        worktreesRoot: join(store.root, 'worktrees'),
        model: () => 'test-model',
        apiKey: () => null,
        workerRunner: async () => ({ reason: 'stop', text: '{}' }),
      })
      const res = await orch.spawnTask({ goal: 'x', writeSet: ['src/a.ts'] }, signal())
      record('10. 只读模式（未显式开启可写）禁止派发写任务', res.isError && res.code === 'TASK_FAILED', [
        `code = ${String(res.code)}，message = ${res.text.slice(0, 80)}`,
      ])
      assert(res.isError && res.code === 'TASK_FAILED', '只读模式下不应该能派发写任务')
    }

  } catch (err) {
    record('验收过程中出现异常', false, [err instanceof Error ? err.message : String(err)])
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
