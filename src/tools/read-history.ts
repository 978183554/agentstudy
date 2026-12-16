/**
 * `read_history` —— 按需展开被压缩掉的原始对话。
 *
 * 压缩把较早的消息换成了摘要消息；摘要里会标出它覆盖的事件区间。
 * 模型只在确实需要原文细节时才调用这个工具 —— 默认不把全部历史重新装回上下文。
 */

import { fail, optionalInt, type ToolDefinition, type ToolResult } from './types.ts'

const DEFAULT_MAX_CHARS = 4000
const MAX_CHARS = 20_000

export const readHistoryTool: ToolDefinition = {
  mutates: false,

  spec: {
    name: 'read_history',
    description: [
      '展开被上下文压缩掉的较早对话原文。',
      '摘要消息里会给出它覆盖的 fromSeq 和 toSeq；确认需要原始细节时再调用，避免把全部历史重新塞回上下文。',
      '返回内容可能被截断；可以缩小 fromSeq/toSeq 分段查看。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        fromSeq: { type: 'integer', description: '起始事件序号（含）。' },
        toSeq: { type: 'integer', description: '结束事件序号（含）。' },
        maxChars: {
          type: 'integer',
          description: `最多返回多少字符，默认 ${DEFAULT_MAX_CHARS}，上限 ${MAX_CHARS}。`,
        },
      },
      required: ['fromSeq', 'toSeq'],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const from = args['fromSeq']
    const to = args['toSeq']
    if (typeof from !== 'number' || !Number.isInteger(from) || from < 1) {
      return fail('ARGS_INVALID', '`fromSeq` 必须是大于等于 1 的整数。')
    }
    if (typeof to !== 'number' || !Number.isInteger(to)) {
      return fail('ARGS_INVALID', '`toSeq` 必须是整数。')
    }
    if (to < from) {
      return fail('ARGS_INVALID', '`toSeq` 不能小于 `fromSeq`。')
    }
    const maxArg = optionalInt(args, 'maxChars', { min: 200, max: MAX_CHARS })
    if (!maxArg.ok) return fail('ARGS_INVALID', maxArg.message)
    if (ctx.history === undefined) {
      return fail('HISTORY_UNAVAILABLE', '当前上下文没有可展开的历史（read_history 只在会话 turn 内可用）。')
    }
    return ctx.history.read(from, to, maxArg.value ?? DEFAULT_MAX_CHARS)
  },
}
