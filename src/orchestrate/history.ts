/**
 * 会话历史区间 → 可读文本。
 *
 * 给 `read_history` 用：摘要消息里给出它覆盖的 fromSeq/toSeq，
 * 模型需要细节时按区间展开原文。原文永远在日志里（AGENTS.md 硬约束 4）。
 */

import type { SessionLog } from '../session/log.ts'
import { isEventType, type ContentBlock } from '../session/types.ts'
import type { ToolResult } from '../tools/types.ts'

export function renderHistoryRange(
  log: SessionLog,
  fromSeq: number,
  toSeq: number,
  maxChars: number,
): ToolResult {
  const parts: string[] = []
  for (const event of log.all()) {
    if (event.seq < fromSeq || event.seq > toSeq) continue
    if (isEventType(event, 'user/message')) {
      parts.push(`【用户 #${event.seq}】\n${event.data.text}`)
    } else if (isEventType(event, 'assistant/frame')) {
      const text = blocksText(event.data.blocks)
      if (text.length > 0) parts.push(`【助手 #${event.seq}】\n${text}`)
    } else if (isEventType(event, 'tool/call')) {
      let args = ''
      try {
        args = JSON.stringify(event.data.args) ?? ''
      } catch {
        args = ''
      }
      parts.push(`【调用工具 #${event.seq}】${event.data.name} ${args}`)
    } else if (isEventType(event, 'tool/result')) {
      parts.push(
        `【工具结果 #${event.seq}${event.data.isError ? '（失败）' : ''}】\n${blocksText(event.data.blocks)}`,
      )
    } else if (isEventType(event, 'compaction')) {
      parts.push(`【更早的压缩摘要 #${event.seq}】\n${event.data.summary}`)
    }
  }
  if (parts.length === 0) {
    return {
      text: `事件 #${fromSeq}–#${toSeq} 里没有可展开的对话内容。`,
      isError: false,
      code: null,
    }
  }
  const text = parts.join('\n\n')
  if (text.length <= maxChars) return { text, isError: false, code: null }
  return {
    text: `${text.slice(0, maxChars)}\n…（已截断：原文 ${text.length} 字符，最多显示 ${maxChars}；可缩小 fromSeq/toSeq 分段查看）`,
    isError: false,
    code: null,
  }
}

function blocksText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block) => block.kind === 'text')
    .map((block) => block.text)
    .join('')
}
