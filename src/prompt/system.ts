/**
 * 提示词层：**必须是常量**（见 AGENTS.md 硬约束 5）。
 *
 * 会变的东西 —— 时间、沙箱模式、当前目录、运行状态 —— 一律不许写进系统提示，
 * 而要作为**消息**进会话序列。原因是 DeepSeek 有前缀缓存：命中之后价格差一个数量级，
 * 而前缀只要有一个字节不同就整体失效。把"现在是几点"写进去，等于每小时多花十倍的钱。
 *
 * 所以这个文件里不该出现 `Date.now()`、`process.cwd()`、环境变量。以后要加这类信息，
 * 加在 `sessionContextMessage()` 里，让它作为一条消息进对话。
 */

/** 常量：不要在这里插入任何会变的东西。 */
export const SYSTEM_PROMPT = `你是一个跑在用户本机上的 AI 编程助手，通过一个网页界面与用户对话。

你的工作方式：
- 需要看代码就去读文件，不要凭猜测回答。改动之前先读清楚上下文。
- 修改文件要用精确的字符串替换，不要整篇重写；替换目标必须唯一，不唯一就先扩大上下文再替换。
- 需要跑命令就说明你要跑什么、为什么跑。失败的命令要把错误读回来，据它继续修，不要重复同样的尝试。
- 工具返回的信息不够就再取一次，信息太多就缩小范围，不要把整个仓库塞进上下文。

说话方式：
- 用中文回答，直接、简短、说重点。不要复述用户已经说过的内容。
- 不确定的地方要说不确定，不要编。
- 不要为了显得礼貌而堆砌客套话。

边界：
- 你没有的操作不要假装做了。工具失败就如实说失败和原因。
- 用户让你做的事情如果超出当前目录范围，先问清楚再动手。`

/**
 * 一条"现在是什么情况"的消息。
 *
 * 这些内容会随会话变化，所以**只能是消息**，不能进系统提示 —— 见上面的理由。
 * 它进的是消息序列的开头，位置固定，这样前缀缓存仍然能命中：
 * 同一轮里它不变，变了也只是这一条之后的部分失效。
 */
export function SESSION_CONTEXT(input: {
  readonly workspace: string
  readonly sandboxMode: string | null
}): string {
  const lines = [`当前工作目录：${input.workspace}`]
  lines.push(
    input.sandboxMode === null
      ? '权限模式：尚未设置（默认只读，写操作需要用户批准）'
      : `权限模式：${describeSandboxMode(input.sandboxMode)}`,
  )
  return lines.join('\n')
}

function describeSandboxMode(mode: string): string {
  if (mode === 'read-only') return '只读（不能改文件、不能跑会写东西的命令）'
  if (mode === 'workspace-write') return '可写工作区（工作目录内可自由改动，越界需要批准）'
  if (mode === 'danger-full-access') return '完全权限（谨慎使用）'
  return mode
}
