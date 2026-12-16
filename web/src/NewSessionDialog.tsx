import { useState } from 'react'
import type { ModelOption } from './api.ts'

interface NewSessionDialogProps {
  readonly defaultWorkspace: string
  readonly defaultModel: string
  readonly models: ModelOption[]
  readonly onCancel: () => void
  readonly onCreate: (input: { title: string; workspace: string; model: string }) => Promise<void>
}

/**
 * 新建会话。
 *
 * 两个必填项：**在哪干活**和**用哪个模型**。会话一旦建好，工作目录就定下了，
 * 换目录要新建一个 —— 这样"这个会话是在哪个目录里干的"永远只有一个答案，
 * 以后做路径边界时不用猜。
 */
export function NewSessionDialog(props: NewSessionDialogProps): React.JSX.Element {
  const [title, setTitle] = useState('')
  const [workspace, setWorkspace] = useState(props.defaultWorkspace)
  const [model, setModel] = useState(props.defaultModel)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function create(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      await props.onCreate({
        title: title.trim().length > 0 ? title.trim() : '新会话',
        workspace: workspace.trim(),
        model: model.trim(),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="drawer-backdrop" onClick={props.onCancel}>
      <div className="dialog" onClick={(event) => event.stopPropagation()}>
        <div className="drawer-head">
          <span className="drawer-title">新会话</span>
          <button className="icon-btn" onClick={props.onCancel} title="取消">
            ✕
          </button>
        </div>

        <div className="drawer-body">
          <section className="field">
            <label className="field-label" htmlFor="new-title">
              标题
            </label>
            <input
              id="new-title"
              type="text"
              value={title}
              placeholder="新会话"
              autoComplete="off"
              autoFocus
              onChange={(event) => setTitle(event.target.value)}
            />
          </section>

          <section className="field">
            <label className="field-label" htmlFor="new-workspace">
              在哪个目录干活
            </label>
            <input
              id="new-workspace"
              type="text"
              value={workspace}
              autoComplete="off"
              onChange={(event) => setWorkspace(event.target.value)}
            />
            <div className="field-hint">
              这个目录会被记进会话里，之后不跟着启动参数变。以后读写文件的边界就按它算。
            </div>
          </section>

          <section className="field">
            <label className="field-label" htmlFor="new-model">
              模型
            </label>
            <input
              id="new-model"
              type="text"
              value={model}
              autoComplete="off"
              list="model-options"
              onChange={(event) => setModel(event.target.value)}
            />
            <datalist id="model-options">
              {props.models.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </datalist>
            <div className="field-hint">之后还能随时换；换模型这件事会被记进会话历史。</div>
          </section>

          {error !== null ? <div className="feedback bad">{error}</div> : null}

          <div className="row">
            <button
              className="btn"
              disabled={busy || workspace.trim().length === 0 || model.trim().length === 0}
              onClick={() => void create()}
            >
              {busy ? '创建中…' : '创建'}
            </button>
            <button className="btn ghost" disabled={busy} onClick={props.onCancel}>
              取消
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
