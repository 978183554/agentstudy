/**
 * `update_todos` —— 主控给用户看的待办清单（M2 的 todo）。
 *
 * 每次调用都传完整清单（整体替换），状态变化写进 `todo/update` 事件；
 * 界面上的列表就是从事件投影出来的，不另存一份状态。
 */

import { fail, type ToolDefinition, type TodoItem, type ToolResult } from './types.ts'

const MAX_ITEMS = 50

export const todoTool: ToolDefinition = {
  mutates: false,
  audience: ['master'],

  spec: {
    name: 'update_todos',
    description: [
      '更新给用户看的待办清单。',
      '传入完整的清单（整体替换）：每项有 text 和 status（pending / in_progress / done）。',
      '拆解任务后调用一次，推进过程中随时更新；简单问答不需要用。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: `待办项，最多 ${MAX_ITEMS} 项。`,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: '待办内容。' },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done'],
                description: '状态。',
              },
            },
            required: ['text', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const raw = args['items']
    if (!Array.isArray(raw)) {
      return fail('ARGS_INVALID', '`items` 必须是数组。')
    }
    if (raw.length > MAX_ITEMS) {
      return fail('ARGS_INVALID', `待办清单最多 ${MAX_ITEMS} 项（收到 ${raw.length} 项）。`)
    }
    const items: TodoItem[] = []
    for (let index = 0; index < raw.length; index += 1) {
      const entry = raw[index]
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        return fail('ARGS_INVALID', `\`items[${index}]\` 必须是对象。`)
      }
      const record = entry as Record<string, unknown>
      const text = record['text']
      const status = record['status']
      if (typeof text !== 'string' || text.trim().length === 0) {
        return fail('ARGS_INVALID', `\`items[${index}].text\` 必须是非空字符串。`)
      }
      if (status !== 'pending' && status !== 'in_progress' && status !== 'done') {
        return fail(
          'ARGS_INVALID',
          `\`items[${index}].status\` 只能是 pending / in_progress / done。`,
        )
      }
      items.push({ text: text.trim(), status })
    }
    if (ctx.todos === undefined) {
      return fail('TODO_UNAVAILABLE', '当前上下文不能更新待办（update_todos 只在主控 turn 内可用）。')
    }
    return ctx.todos.replace(items)
  },
}
