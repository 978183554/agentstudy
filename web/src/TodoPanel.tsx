/**
 * 待办清单（M2 todo）：主控通过 update_todos 工具维护，事件投影而来。
 */

import type { TodoItem } from './api.ts'

const ICON: Record<TodoItem['status'], string> = {
  pending: '○',
  in_progress: '◐',
  done: '●',
}

const LABEL: Record<TodoItem['status'], string> = {
  pending: '待办',
  in_progress: '进行中',
  done: '已完成',
}

export function TodoPanel({ todos }: { todos: readonly TodoItem[] }): React.JSX.Element | null {
  if (todos.length === 0) return null
  const done = todos.filter((item) => item.status === 'done').length
  return (
    <section className="todo-panel">
      <div className="todo-head">
        待办 <span className="muted">{done}/{todos.length}</span>
      </div>
      <ul className="todo-list">
        {todos.map((todo, index) => (
          <li key={index} className={`todo-item todo-${todo.status}`} title={LABEL[todo.status]}>
            <span className="todo-icon">{ICON[todo.status]}</span>
            <span className="todo-text">{todo.text}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
