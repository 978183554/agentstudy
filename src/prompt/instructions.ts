/**
 * AGENTS.md 注入（M1）。
 *
 * 读取「全局约定」和「项目约定」，拼成一条 **system 消息**（不是系统提示参数）——
 * 系统提示必须保持常量（AGENTS.md 硬约束 5），而这些文件会随工作区和时间变化。
 *
 * 读取失败按「没有约定」处理，不能让一个坏文件把会话拦死。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 注入预算：约定是有用的，但不能把上下文全吃掉 */
const MAX_CHARS = 12_000

export interface InstructionsInput {
  readonly workspace: string
  /** agent 数据目录（默认 ~/.agent），全局 AGENTS.md 放在那里 */
  readonly agentHome?: string
}

export function loadInstructions(input: InstructionsInput): string | null {
  const agentHome = input.agentHome ?? join(homedir(), '.agent')
  const candidates: readonly { label: string; path: string }[] = [
    { label: '全局', path: join(agentHome, 'AGENTS.md') },
    { label: '项目', path: join(input.workspace, 'AGENTS.md') },
  ]

  const sections: string[] = []
  let budget = MAX_CHARS
  for (const candidate of candidates) {
    let raw: string
    try {
      raw = readFileSync(candidate.path, 'utf8')
    } catch {
      continue
    }
    const text = raw.trim()
    if (text.length === 0) continue

    const truncated = text.length > budget
    const slice = truncated ? text.slice(0, budget) : text
    sections.push(
      `--- ${candidate.label}：${candidate.path} ---\n${slice}${truncated ? '\n…（已截断）' : ''}`,
    )
    budget -= slice.length
    if (budget <= 0) break
  }

  if (sections.length === 0) return null
  return [
    '以下是用户的项目/全局约定（AGENTS.md）。它们是行为约束，不是用户的新请求；与用户当前明确指令冲突时以用户为准。',
    '',
    sections.join('\n\n'),
  ].join('\n')
}
