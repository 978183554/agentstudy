/**
 * 主控专用的编排工具：spawn_task / wait_tasks / list_tasks。
 *
 * 这三个工具**只对主控可见**（audience: ['master']）。它们自己不干活：
 * 真正创建 worktree、启动子 Agent、跑校验的是编排层（src/orchestrate/orchestrator.ts），
 * 工具层只把参数和取消信号转交过去。
 *
 * 为什么必须有它们：主控不直接 edit / run_command，否则它就会绕过子 Agent、校验和隔离
 * —— "主控不执行具体任务"必须是工具表层面的硬约束，不能靠提示词（见 ORCHESTRATION-DESIGN.md 2.1）。
 */

import { fail, ok, optionalInt, requireString, type ToolDefinition, type ToolResult } from './types.ts'

function requireStringArray(
  args: Record<string, unknown>,
  key: string,
): { readonly ok: true; readonly value: string[] } | { readonly ok: false; readonly message: string } {
  const raw = args[key]
  if (!Array.isArray(raw)) {
    return { ok: false, message: `\`${key}\` 必须是字符串数组。` }
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return { ok: false, message: `\`${key}\` 的每一项都必须是非空字符串。` }
    }
    out.push(item.trim())
  }
  return { ok: true, value: out }
}

export const spawnTaskTool: ToolDefinition = {
  mutates: true,
  audience: ['master'],

  spec: {
    name: 'spawn_task',
    description: [
      '派发一个编码子任务。子任务会在独立的工作区（git worktree）里由子 Agent 执行，',
      '完成后自动做确定性校验，通过才把补丁应用回主工作区。',
      '本工具立即返回 taskId，不等待完成；之后用 wait_tasks 等待结果，用 list_tasks 查看进度。',
      'writeSet 是允许改动的文件白名单（相对路径，用 / 分隔）；子 Agent 改了白名单以外的文件会被校验拒绝。',
      'acceptance 是一条验收命令（如 "pytest tests/test_auth.py -x"），退出码必须等于 expectExit（默认 0）。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '要完成的事情，一句话说清楚目标与验收标准。' },
        writeSet: {
          type: 'array',
          items: { type: 'string' },
          description: '允许改动的文件路径列表（相对工作区，使用 / 分隔）。',
        },
        acceptance: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '验收命令。' },
            expectExit: { type: 'integer', description: '期望退出码，默认 0。' },
          },
          required: ['command'],
          additionalProperties: false,
        },
      },
      required: ['goal', 'writeSet'],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    if (ctx.orchestrator === undefined) {
      return fail('ORCHESTRATOR_UNAVAILABLE', '当前会话没有挂载编排器，不能派发子任务。')
    }
    const goal = requireString(args, 'goal')
    if (!goal.ok) return fail('ARGS_INVALID', goal.message)
    const writeSet = requireStringArray(args, 'writeSet')
    if (!writeSet.ok) return fail('ARGS_INVALID', writeSet.message)

    const acceptance = args['acceptance']
    if (acceptance !== undefined && acceptance !== null) {
      if (typeof acceptance !== 'object' || Array.isArray(acceptance)) {
        return fail('ARGS_INVALID', '`acceptance` 必须是对象 { command, expectExit? }。')
      }
      const record = acceptance as Record<string, unknown>
      if (typeof record['command'] !== 'string' || record['command'].trim().length === 0) {
        return fail('ARGS_INVALID', '`acceptance.command` 必须是非空字符串。')
      }
    }

    return await ctx.orchestrator.spawnTask(args, ctx.signal)
  },
}

export const waitTasksTool: ToolDefinition = {
  mutates: false,
  audience: ['master'],

  spec: {
    name: 'wait_tasks',
    description: [
      '等待一个或多个子任务结束（完成 / 失败 / 陈旧 / 待人工 / 取消），返回每个任务的结论与校验结果。',
      'taskIds 省略时等待当前所有未结束的任务。',
      '建议在 spawn_task 之后调用，拿到结果再回答用户。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        taskIds: {
          type: 'array',
          items: { type: 'string' },
          description: '要等待的任务 id 列表；省略表示等待所有未结束任务。',
        },
        timeoutMs: {
          type: 'integer',
          description: '最多等多久（毫秒），默认 600000（10 分钟）。',
        },
      },
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    if (ctx.orchestrator === undefined) {
      return fail('ORCHESTRATOR_UNAVAILABLE', '当前会话没有挂载编排器。')
    }
    if (args['taskIds'] !== undefined) {
      const ids = requireStringArray(args, 'taskIds')
      if (!ids.ok) return fail('ARGS_INVALID', ids.message)
    }
    const timeout = optionalInt(args, 'timeoutMs', { min: 1000, max: 1_800_000 })
    if (!timeout.ok) return fail('ARGS_INVALID', timeout.message)
    return await ctx.orchestrator.waitTasks(args, ctx.signal)
  },
}

export const listTasksTool: ToolDefinition = {
  mutates: false,
  audience: ['master'],

  spec: {
    name: 'list_tasks',
    description: '列出这个会话派发过的所有任务及其当前状态（排队 / 运行 / 校验 / 完成 / 失败）。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },

  async run(_args, ctx): Promise<ToolResult> {
    if (ctx.orchestrator === undefined) {
      return fail('ORCHESTRATOR_UNAVAILABLE', '当前会话没有挂载编排器。')
    }
    try {
      return await Promise.resolve(ctx.orchestrator.listTasks())
    } catch (err) {
      return fail('TASK_FAILED', err instanceof Error ? err.message : String(err))
    }
  },
}

/** 给测试用：检查工具名字与参数校验路径 */
export const okResult = ok
