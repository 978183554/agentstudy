import { useState } from 'react'
import type { ModelOption, SettingsPayload } from './api.ts'

interface SettingsPanelProps {
  readonly settings: SettingsPayload | null
  readonly models: ModelOption[]
  readonly modelsSource: 'api' | 'preset'
  readonly modelsReason: string | null
  readonly onClose: () => void
  readonly onSave: (patch: { apiKey?: string | null; model?: string | null }) => Promise<void>
}

const SOURCE_TEXT: Record<SettingsPayload['apiKeySource'], string> = {
  settings: '正在使用你在这里设置的 key',
  env: '正在使用环境变量 DEEPSEEK_API_KEY 里的 key',
  none: '还没有 key，模型调不通（S3 才真正用到）',
}

/**
 * 设置。目前只有两件事：API key 和「新建会话时的默认模型」。
 *
 * 两条刻意的做法：
 *  - **已保存的 key 不回显原文**，只显示脱敏后的样子。想改就整个覆盖写一把新的。
 *  - 模型列表优先用官方拉回来的，拉不到就显示预置的几个，**并且永远留一个手填框** ——
 *    模型名是会过期的，界面不该被一份写死的列表锁死。
 */
export function SettingsPanel(props: SettingsPanelProps): React.JSX.Element {
  const { settings, models, modelsSource, modelsReason } = props

  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [modelDraft, setModelDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)

  const customModel = modelDraft.trim()

  async function save(): Promise<void> {
    setSaving(true)
    setFeedback(null)
    try {
      const patch: { apiKey?: string | null; model?: string | null } = {}
      const key = apiKeyDraft.trim()
      if (key.length > 0) patch.apiKey = key
      if (customModel.length > 0) patch.model = customModel
      if (Object.keys(patch).length === 0) {
        setFeedback('没有改动')
        return
      }
      await props.onSave(patch)
      setApiKeyDraft('')
      setFeedback('已保存')
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  async function clearKey(): Promise<void> {
    setSaving(true)
    setFeedback(null)
    try {
      await props.onSave({ apiKey: null })
      setApiKeyDraft('')
      setFeedback('已清除')
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="drawer-backdrop" onClick={props.onClose}>
      <div className="drawer" onClick={(event) => event.stopPropagation()}>
        <div className="drawer-head">
          <span className="drawer-title">设置</span>
          <button className="icon-btn" onClick={props.onClose} title="关闭">
            ✕
          </button>
        </div>

        <div className="drawer-body">
          <section className="field">
            <label className="field-label" htmlFor="api-key">
              DeepSeek API key
            </label>
            <input
              id="api-key"
              type="password"
              value={apiKeyDraft}
              placeholder={settings?.apiKeyMasked ?? 'sk-...'}
              autoComplete="off"
              onChange={(event) => setApiKeyDraft(event.target.value)}
            />
            <div className="field-hint">
              {settings === null
                ? '读取中…'
                : settings.hasApiKey
                  ? `已配置：${settings.apiKeyMasked ?? ''} —— ${SOURCE_TEXT[settings.apiKeySource]}`
                  : SOURCE_TEXT.none}
            </div>
            <div className="field-hint">
              留空表示不改动。已经保存的 key <strong>不会回显原文</strong>，要换就整把覆盖。
            </div>
            <div className="row">
              <button className="btn" disabled={saving || apiKeyDraft.trim().length === 0} onClick={() => void save()}>
                保存
              </button>
              <button
                className="btn ghost"
                disabled={saving || settings?.apiKeySource !== 'settings'}
                onClick={() => void clearKey()}
              >
                清除已保存的 key
              </button>
            </div>
            {settings?.envKeyPresent === true && settings.apiKeySource === 'none' ? (
              <div className="field-hint warn">
                环境变量里有 key 但读取失败，检查一下进程启动时的环境变量。
              </div>
            ) : null}
          </section>

          <section className="field">
            <label className="field-label" htmlFor="default-model">
              新建会话时的默认模型
            </label>
            <select
              id="default-model"
              value={models.some((m) => m.id === customModel) ? customModel : ''}
              onChange={(event) => setModelDraft(event.target.value)}
            >
              <option value="">
                {settings?.defaultModel === null || settings?.defaultModel === undefined
                  ? '（跟随启动参数）'
                  : `（当前：${settings.defaultModel}）`}
              </option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
            <div className="field-hint">
              {modelsSource === 'api'
                ? '列表来自 DeepSeek 官方接口。'
                : `列表是预置的：${modelsReason ?? '没拿到官方列表'}`}
            </div>
            <input
              type="text"
              value={modelDraft}
              placeholder="也可以直接手填模型 id，例如 deepseek-flash"
              autoComplete="off"
              onChange={(event) => setModelDraft(event.target.value)}
            />
            <div className="row">
              <button className="btn" disabled={saving} onClick={() => void save()}>
                {saving ? '保存中…' : '保存'}
              </button>
              <button
                className="btn ghost"
                disabled={saving}
                onClick={() => {
                  setModelDraft('')
                  setFeedback(null)
                }}
              >
                重置为空
              </button>
            </div>
          </section>

          <section className="field">
            <div className="field-label">数据目录</div>
            <div className="mono small">{settings?.home ?? '…'}</div>
            <div className="field-hint">会话与设置都存在这里；设置文件的权限已经收窄到只有本人可读。</div>
          </section>

          {feedback !== null ? <div className="feedback">{feedback}</div> : null}
        </div>
      </div>
    </div>
  )
}
