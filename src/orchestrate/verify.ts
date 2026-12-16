/**
 * 确定性校验（ORCHESTRATION-DESIGN.md 第 7 节）。
 *
 * 本文件**不调用模型**。四类检查全部可以用代码 / 命令判定：
 *   - write-set-respected：子任务改了 writeSet 之外的文件吗
 *   - assumptions-valid：子任务依赖的文件在任务期间被改了吗（陈旧读）
 *   - patch-applies：补丁能在主工作区干净应用吗
 *   - acceptance：验收命令的退出码等于期望值吗
 *
 * 还有一条 worker-completed：子任务自己是否正常结束（不是 error / aborted）。
 *
 * 语义校验（第 3 层）不在这里：本实现里所有结论都靠这些确定性检查收口；
 * 判不了的情况转人工（NEED_HUMAN / FAIL）。
 */

import type {
  AgentResultData,
  TaskAcceptanceData,
  VerdictCheckData,
  VerdictData,
  VerdictKind,
} from '../session/types.ts'
import { runCommandTool } from '../tools/run-command.ts'
import { git, patchApplies } from './worktree.ts'

export interface VerifyTaskInput {
  readonly taskId: string
  readonly writeSet: readonly string[]
  readonly acceptance: TaskAcceptanceData | null
  readonly baseCommit: string | null
  readonly result: AgentResultData
  readonly changedFiles: readonly string[]
  readonly worktree: string
  readonly workspace: string
  readonly signal: AbortSignal
}

/** 验收命令最长跑多久（跟工具层默认值一致） */
const ACCEPTANCE_TIMEOUT_MS = 120_000

export async function verifyTask(input: VerifyTaskInput): Promise<VerdictData> {
  const checks: VerdictCheckData[] = []
  const reasons: string[] = []

  // ---- 0. 子任务本身是否正常结束 -------------------------------------------
  if (input.result.status !== 'DONE') {
    checks.push({
      name: 'worker-completed',
      result: 'FAIL',
      detail: '子任务没有正常结束（result.status = FAILED）',
    })
    reasons.push('子任务执行失败，未产出可验收的结果。')
  } else {
    checks.push({ name: 'worker-completed', result: 'PASS', detail: '子任务正常结束' })
  }

  // ---- 1. 写集越界 ---------------------------------------------------------
  const writeSet = new Set(input.writeSet)
  const outside = input.changedFiles.filter((file) => !writeSet.has(file))
  if (outside.length === 0) {
    checks.push({
      name: 'write-set-respected',
      result: 'PASS',
      detail:
        input.changedFiles.length === 0
          ? '子任务没有改动任何文件'
          : `改动 ${input.changedFiles.length} 个文件，均在 writeSet 内`,
    })
  } else {
    const detail = `改了 writeSet 之外的文件：${outside.join('、')}`
    checks.push({ name: 'write-set-respected', result: 'FAIL', detail })
    reasons.push(detail)
  }

  // ---- 2. 依赖假设（陈旧读）-----------------------------------------------
  let stale = false
  const staleDetails: string[] = []
  for (const assumption of input.result.assumptions) {
    const path = normalizeRelPath(assumption.path)
    if (path === null) continue
    if (input.baseCommit === null) continue
    const changed = await assumptionChanged(input.workspace, input.baseCommit, path)
    if (changed) {
      stale = true
      staleDetails.push(path)
    }
  }
  if (input.result.assumptions.length === 0) {
    checks.push({ name: 'assumptions-valid', result: 'SKIP', detail: '子任务未声明依赖假设' })
  } else if (stale) {
    const detail = `任务期间主工作区改动了子任务依赖的文件：${staleDetails.join('、')}`
    checks.push({ name: 'assumptions-valid', result: 'FAIL', detail })
    reasons.push(detail)
  } else {
    checks.push({
      name: 'assumptions-valid',
      result: 'PASS',
      detail: `子任务声明的 ${input.result.assumptions.length} 项依赖均未变化`,
    })
  }

  // ---- 3. 补丁可应用 -------------------------------------------------------
  const applies = await patchApplies(input.workspace, input.result.patch)
  checks.push({
    name: 'patch-applies',
    result: applies.ok ? 'PASS' : 'FAIL',
    detail: applies.detail,
  })
  if (!applies.ok) reasons.push(`补丁无法应用：${applies.detail}`)

  // ---- 4. 验收命令 ---------------------------------------------------------
  // 只有前面的便宜检查都通过才跑验收（省时间；失败信息已经足够）
  const priorFailed = checks.some((check) => check.result === 'FAIL')
  if (input.acceptance === null) {
    checks.push({ name: 'acceptance', result: 'SKIP', detail: '任务未指定验收命令' })
  } else if (priorFailed) {
    checks.push({ name: 'acceptance', result: 'SKIP', detail: '前置检查未通过，跳过验收命令' })
  } else {
    const acceptance = await runAcceptance(
      input.acceptance,
      input.worktree,
      input.signal,
    )
    checks.push({
      name: 'acceptance',
      result: acceptance.ok ? 'PASS' : 'FAIL',
      detail: acceptance.detail,
    })
    if (!acceptance.ok) reasons.push(`验收命令失败：${acceptance.detail}`)
  }

  const failed = checks.filter((check) => check.result === 'FAIL')
  let verdict: VerdictKind = 'PASS'
  if (stale) verdict = 'STALE'
  else if (failed.length > 0) verdict = 'FAIL'

  if (verdict === 'PASS') {
    reasons.length = 0
    reasons.push('全部确定性检查通过。')
  }

  return { taskId: input.taskId, verdict, checks, reasons }
}

async function assumptionChanged(
  workspace: string,
  baseCommit: string,
  path: string,
): Promise<boolean> {
  // 主工作区当前内容 vs 基线提交：不一样（退出码 1）就说明这个依赖在任务期间变了
  const r = await git(workspace, ['diff', '--quiet', baseCommit, '--', path])
  if (r.code === 0) return false
  if (r.code === 1) return true
  // 出错时保守判为"已变化"，宁可拒绝也不放过
  return true
}

interface AcceptanceOutcome {
  readonly ok: boolean
  readonly detail: string
}

async function runAcceptance(
  acceptance: TaskAcceptanceData,
  worktree: string,
  signal: AbortSignal,
): Promise<AcceptanceOutcome> {
  const result = await runCommandTool.run(
    { command: acceptance.command, timeout_ms: ACCEPTANCE_TIMEOUT_MS },
    {
      workspace: worktree,
      mode: 'danger-full-access',
      signal,
      defaultTimeoutMs: ACCEPTANCE_TIMEOUT_MS,
    },
  )
  if (result.isError) {
    return {
      ok: false,
      detail: `验收命令没有正常执行（${result.code ?? '未知错误'}）：${clip(result.text, 1500)}`,
    }
  }
  const match = /退出码：(-?\d+)/.exec(result.text)
  if (match === null) {
    return { ok: false, detail: `无法从验收输出中读出退出码：${clip(result.text, 1500)}` }
  }
  const exitCode = Number.parseInt(match[1] ?? '', 10)
  if (exitCode === acceptance.expectExit) {
    return { ok: true, detail: `验收命令退出码 ${String(exitCode)}（期望 ${String(acceptance.expectExit)}）` }
  }
  return {
    ok: false,
    detail:
      `验收命令退出码 ${String(exitCode)}，期望 ${String(acceptance.expectExit)}。` +
      `\n${clip(result.text, 2000)}`,
  }
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…（已截断，原长 ${String(text.length)} 字符）`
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
