/**
 * 编排层的 git 工具：worktree 的创建/删除、差异化补丁的生成与校验/应用。
 *
 * 为什么隔离用 git worktree：
 *   - 每个子任务一个独立目录，子 Agent 看不到主工作区后续的变化；
 *   - 主工作区在任何时刻只有一个写者（主控），从根上避免"两个会话同时改同一文件"；
 *   - 子任务结束时用 git diff 得到补丁，主控校验后 `git apply` 原子应用。
 *
 * 这一层不做任何裁决 —— 它只负责"读状态 / 改文件 / 报告成功失败"。
 * 权限与校验由上层（verify.ts / orchestrator.ts）决定。
 */

import { spawn } from 'node:child_process'

export interface ProcessResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

export interface RunProcessOptions {
  readonly cwd?: string
  readonly input?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

/** 跑一个普通子进程，收集 stdout/stderr。不通过 shell，参数不经过二次解释。 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: RunProcessOptions = {},
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: process.env,
      })
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code, stdout, stderr })
    }
    const onAbort = (): void => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已经退出
      }
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      stderr += err instanceof Error ? err.message : String(err)
      finish(null)
    })
    // 用 close 而不是 exit：要等 stdout/stderr 流关闭，避免丢最后一段输出
    child.on('close', (code) => finish(code))

    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 已退出
        }
        finish(null)
      }, options.timeoutMs)
      timer.unref()
    }

    if (options.input !== undefined) child.stdin?.end(options.input)
    else child.stdin?.end()
  })
}

export function git(
  cwd: string,
  args: readonly string[],
  options: Omit<RunProcessOptions, 'cwd'> = {},
): Promise<ProcessResult> {
  return runProcess('git', ['-C', cwd, ...args], options)
}

/** 工作区是不是一个 git 仓库（且必须是仓库根，否则写集路径的含义会错位） */
export async function isGitWorkTree(
  workspace: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  const inside = await git(workspace, ['rev-parse', '--is-inside-work-tree'])
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return {
      ok: false,
      detail: `工作区不是 git 仓库（需要 git 来创建隔离工作区）。git 输出：${(inside.stderr || inside.stdout).trim()}`,
    }
  }
  const top = await git(workspace, ['rev-parse', '--show-toplevel'])
  if (top.code !== 0) {
    return { ok: false, detail: `无法定位仓库根目录：${top.stderr.trim()}` }
  }
  const normalize = (p: string): string => p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (normalize(top.stdout) !== normalize(workspace)) {
    return {
      ok: false,
      detail: `工作区必须是 git 仓库根目录。当前工作区：${workspace}；仓库根目录：${top.stdout.trim()}`,
    }
  }
  return { ok: true }
}

export async function headCommit(
  workspace: string,
): Promise<{ readonly ok: true; readonly value: string } | { readonly ok: false; readonly detail: string }> {
  const r = await git(workspace, ['rev-parse', 'HEAD'])
  if (r.code !== 0) {
    return { ok: false, detail: `读取 HEAD 失败（仓库可能还没有任何提交）：${r.stderr.trim()}` }
  }
  const value = r.stdout.trim()
  if (value.length === 0) return { ok: false, detail: '读取 HEAD 失败：输出为空' }
  return { ok: true, value }
}

export async function worktreeAdd(
  workspace: string,
  path: string,
  commit: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  const r = await git(workspace, ['worktree', 'add', '--detach', path, commit], { timeoutMs: 120_000 })
  if (r.code !== 0) {
    return { ok: false, detail: (r.stderr || r.stdout).trim() || `git worktree add 退出码 ${String(r.code)}` }
  }
  return { ok: true }
}

export async function worktreeRemove(workspace: string, path: string): Promise<void> {
  await git(workspace, ['worktree', 'remove', '--force', path], { timeoutMs: 60_000 })
  await git(workspace, ['worktree', 'prune']).catch(() => undefined)
}

export interface WorktreeDiff {
  readonly patch: string
  readonly files: readonly string[]
}

/** 读取子任务 worktree 相对基线提交的全部改动（含新建文件），生成可应用的补丁。 */
export async function worktreeDiff(
  worktree: string,
): Promise<{ readonly ok: true; readonly value: WorktreeDiff } | { readonly ok: false; readonly detail: string }> {
  const add = await git(worktree, ['add', '-A'])
  if (add.code !== 0) return { ok: false, detail: `git add -A 失败：${add.stderr.trim()}` }

  const filesResult = await git(worktree, ['diff', '--cached', '--name-only'])
  if (filesResult.code !== 0) {
    return { ok: false, detail: `读取改动文件列表失败：${filesResult.stderr.trim()}` }
  }
  const files = filesResult.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  const patchResult = await git(worktree, [
    '-c',
    'core.autocrlf=false',
    'diff',
    '--cached',
    '--binary',
    '--full-index',
  ])
  if (patchResult.code !== 0) {
    return { ok: false, detail: `生成补丁失败：${patchResult.stderr.trim()}` }
  }

  return { ok: true, value: { patch: patchResult.stdout, files } }
}

export async function patchApplies(
  workspace: string,
  patch: string,
): Promise<{ readonly ok: true; readonly detail: string } | { readonly ok: false; readonly detail: string }> {
  if (patch.trim().length === 0) return { ok: true, detail: '补丁为空（子任务没有改动任何文件）' }
  const r = await git(workspace, ['apply', '--check', '--whitespace=nowarn', '-'], { input: patch })
  if (r.code !== 0) {
    return { ok: false, detail: (r.stderr || r.stdout).trim() || `git apply --check 退出码 ${String(r.code)}` }
  }
  return { ok: true, detail: '补丁可以在当前工作区干净应用' }
}

export async function patchApply(
  workspace: string,
  patch: string,
): Promise<{ readonly ok: true; readonly detail: string } | { readonly ok: false; readonly detail: string }> {
  if (patch.trim().length === 0) return { ok: true, detail: '补丁为空，无需应用' }
  const r = await git(workspace, ['apply', '--whitespace=nowarn', '-'], { input: patch })
  if (r.code !== 0) {
    return { ok: false, detail: (r.stderr || r.stdout).trim() || `git apply 退出码 ${String(r.code)}` }
  }
  return { ok: true, detail: '补丁已应用到主工作区' }
}
