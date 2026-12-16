import type { Message } from './api.ts'

const ROLE_LABEL: Record<Message['role'], string> = {
  user: '你',
  assistant: '助手',
  'tool-call': '调用工具',
  'tool-result': '工具结果',
  compaction: '上下文压缩',
}

/** 超过这个长度就先折起来，别让一条结果把整屏占满 */
const COLLAPSE_OVER_CHARS = 400

function textOf(blocks: { kind: string; text?: string }[]): string {
  return blocks
    .filter((block) => block.kind === 'text')
    .map((block) => block.text ?? '')
    .join('')
}

function thinkingOf(blocks: { kind: string; text?: string }[]): string {
  return blocks
    .filter((block) => block.kind === 'thinking')
    .map((block) => block.text ?? '')
    .join('')
}

/**
 * 一条消息。
 *
 * 这里只管"怎么画"，不管"画哪些" —— 消息从哪来、算不算重复，都由服务端说了算。
 *
 * 两个跟"能不能用得下去"直接相关的做法：
 *   - 工具调用和工具结果**默认折叠**。一次会话里工具消息往往比对话还多，
 *     全展开会把真正的对话冲得找不着。
 *   - 思考内容也折叠。它有价值（能看出模型怎么想的），但不该抢占正文的位置。
 */
export function MessageRow({ message }: { message: Message }): React.JSX.Element {
  if (message.role === 'user') {
    return (
      <article className="msg user">
        <div className="role">
          {ROLE_LABEL.user}
          <span className="seq">#{message.eventSeq}</span>
        </div>
        <div className="body">{message.text}</div>
      </article>
    )
  }

  if (message.role === 'assistant') {
    const text = textOf(message.blocks)
    const thinking = thinkingOf(message.blocks)

    return (
      <article className="msg assistant">
        <div className="role">
          {ROLE_LABEL.assistant}
          <span className="seq">#{message.eventSeq}</span>
        </div>
        {thinking.length > 0 ? (
          <details className="fold thinking">
            <summary>
              思考过程 <span className="muted">{thinking.length} 字</span>
            </summary>
            <div className="body">{thinking}</div>
          </details>
        ) : null}
        <div className="body">
          {text.length === 0 ? <span className="muted">（这一轮没有正文）</span> : text}
        </div>
      </article>
    )
  }

  if (message.role === 'tool-call') {
    const args = JSON.stringify(message.args, null, 2) ?? 'null'
    return (
      <article className="msg tool">
        <details className="fold" open={args.length < COLLAPSE_OVER_CHARS}>
          <summary>
            <span className="tool-name">{message.name}</span>
            <span className="seq">#{message.eventSeq}</span>
          </summary>
          <pre className="body mono small">{args}</pre>
        </details>
      </article>
    )
  }

  if (message.role === 'compaction') {
    return (
      <article className="msg compaction">
        <div className="role">
          较早对话已压缩
          <span className="seq">
            #{message.eventSeq} · 覆盖事件 #{message.fromSeq}–#{message.toSeq}
          </span>
        </div>
        <div className="body">{message.summary}</div>
      </article>
    )
  }

  const text = textOf(message.blocks)
  return (
    <article className={`msg tool${message.isError ? ' error' : ''}`}>
      <details className="fold" open={message.isError || text.length < COLLAPSE_OVER_CHARS}>
        <summary>
          {message.isError ? '工具失败' : '工具结果'}
          <span className="muted">{text.length} 字</span>
          <span className="seq">#{message.eventSeq}</span>
        </summary>
        <pre className="body mono small">{text}</pre>
      </details>
    </article>
  )
}
