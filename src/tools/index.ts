/**
 * 工具注册表 —— **编译期静态**（AGENTS.md 硬约束 1）。
 *
 * 这里没有插件加载器、没有运行期注册发现、没有工具清单文件。
 * 加一个工具就是**改下面这一个数组**。刻意的：集成式项目不为"以后可能有第三方扩展"预留机制。
 *
 * 顺序也是刻意的 —— 它决定工具说明在请求里出现的次序。
 * 说明的顺序稳定，前缀缓存才能命中（AGENTS.md 硬约束 5）；顺序一变，整个前缀作废。
 */

import type { ModelToolSpec } from '../llm/types.ts'
import { editTool } from './edit.ts'
import { listTasksTool, spawnTaskTool, waitTasksTool } from './orchestrate.ts'
import { readHistoryTool } from './read-history.ts'
import { readFileTool } from './read-file.ts'
import { runCommandTool } from './run-command.ts'
import { todoTool } from './todo.ts'
import {
  fail,
  type ToolAudience,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './types.ts'

const REGISTRY: readonly ToolDefinition[] = [
  readFileTool,
  editTool,
  runCommandTool,
  spawnTaskTool,
  waitTasksTool,
  listTasksTool,
  readHistoryTool,
  todoTool,
]

/**
 * 给模型的工具说明。顺序稳定，且**只包含名字、描述、schema** —— 不含凭据、路径、状态。
 *
 * `audience` 省略时返回全部（兼容旧调用）；主控 turn 传 'master'，worker 传 'worker'。
 * 注意：顺序就是请求里工具声明的顺序，必须稳定（前缀缓存，AGENTS.md 硬约束 5）。
 */
export function toolSpecs(audience?: ToolAudience): ModelToolSpec[] {
  return select(audience).map((tool) => tool.spec)
}

export function toolNames(audience?: ToolAudience): string[] {
  return select(audience).map((tool) => tool.spec.name)
}

function select(audience?: ToolAudience): readonly ToolDefinition[] {
  if (audience === undefined) return REGISTRY
  return REGISTRY.filter((tool) => tool.audience === undefined || tool.audience.includes(audience))
}

export function findTool(name: string): ToolDefinition | null {
  return REGISTRY.find((tool) => tool.spec.name === name) ?? null
}

/**
 * 执行一次工具调用。
 *
 * **这个函数永远不抛异常。** 三层兜底：
 *   1. 工具名不认识 → 明确告诉模型有哪些工具可用（它可能是记错了名字）
 *   2. 工具自己返回的失败 → 原样透传
 *   3. 工具内部意外抛了 → 包成一个 INTERNAL 失败
 *
 * 为什么第 3 层必须有：一个没被接住的异常会让整个会话崩掉，而**崩掉的会话不会自己好**。
 * 相反，一个"工具内部出错"的结果喂回模型，它至少还能换个办法试。
 * （SPEC.md 第 7 节第 6 条：错误必须变成喂回模型的信息，不许崩会话。）
 */
export async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const tool = findTool(name)
  if (tool === null) {
    return fail(
      'TOOL_UNKNOWN',
      `没有叫 \`${name}\` 的工具。当前可用的工具是：${toolNames().join('、')}。`,
    )
  }
  if (ctx.audience !== undefined && tool.audience !== undefined && !tool.audience.includes(ctx.audience)) {
    return fail(
      'TOOL_UNKNOWN',
      `工具 \`${name}\` 对当前角色（${ctx.audience}）不可用。当前可用的工具是：${toolNames(ctx.audience).join('、')}。`,
    )
  }

  try {
    return await tool.run(args, ctx)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const stack = err instanceof Error && err.stack ? `\n${err.stack.split('\n').slice(0, 3).join('\n')}` : ''
    return fail(
      'TOOL_INTERNAL',
      `\`${name}\` 内部出错（这是工具自己的 bug，不是你的参数问题）：${message}${stack}`,
    )
  }
}

/** 这个工具会不会改磁盘。只读模式下用它决定要不要拦 */
export function toolMutates(name: string): boolean {
  return findTool(name)?.mutates ?? false
}
