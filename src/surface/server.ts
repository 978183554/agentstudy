/**
 * 交互层的服务端部分：HTTP + SSE + 静态资源。
 *
 * S2 起，这里的事件源是**真实的会话日志**（`src/session/`），不再是占位心跳。
 *
 * 一条刻意的设计约束：**服务端不保存"当前是哪个会话"。**
 * 每个会话相关的接口都显式接收 sessionId（缺省时才回落到 main.ts 给的那个默认值）。
 * 原因见 AGENTS.md 硬约束 3 —— 服务端多存一份"用户现在在看哪个会话"，
 * 就是多一个真相源，它和浏览器不一致的那天极难排查。
 *
 * 安全（见 AGENTS.md 第八节）：
 *   - 只绑 127.0.0.1（由 main.ts 保证），并校验 Host 头防 DNS rebinding
 *   - 首次访问带 token 的 URL → 种 HttpOnly cookie → 之后 EventSource 自动携带
 */

import { Hono } from 'hono'
import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import type { SessionLog } from '../session/log.ts'
import { SessionOpenError, type SessionStore } from '../session/store.ts'
import type { RawEvent, SandboxMode } from '../session/types.ts'
import { maskApiKey, type ApiKeySource, type Settings } from '../storage/settings.ts'
import { abortSession, attachLive, isBusy, startTurn } from '../orchestrate/turn.ts'
import { createOrchestrator, type Orchestrator } from '../orchestrate/orchestrator.ts'
import { MASTER_SYSTEM_PROMPT } from '../prompt/system.ts'
import { toolSpecs } from '../tools/index.ts'
import { requestApprovalOnLog } from '../policy/approval.ts'
import { listWorkspaceDirectory } from './fs-browse.ts'

const COOKIE_NAME = 'agent_token'
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30
const MAX_BODY_BYTES = 1024 * 1024

/** 官方接口。取模型列表和以后发请求都用它。 */
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
/** 拉模型列表最多等这么久；界面不该为了一个下拉框卡住 */
const MODELS_TIMEOUT_MS = 8000

/**
 * 拉不到官方列表时显示的兜底。写成"预置"而不是"默认"，是因为它随时可能过期 ——
 * 官方文档里明确说过旧名字会给退役模型继续服务、迟早要改。
 * 所以界面上一定会同时提供手填框，不让人被这个列表锁死。
 * 名字来源：https://api-docs.deepseek.com/quick_start/pricing
 */
const PRESET_MODELS: readonly { id: string; name: string }[] = [
  { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash（快、便宜，支持看图）' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro（强、贵）' },
]

/** 把官方返回的模型数组收拾成界面要的形状；形状不对的条目直接丢掉，不猜。 */
function normalizeModels(raw: unknown): { id: string; name: string }[] {
  if (!Array.isArray(raw)) return []
  const models: { id: string; name: string }[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const id = record['id']
    if (typeof id !== 'string' || id.length === 0) continue
    const name = record['name']
    models.push({
      id,
      name: typeof name === 'string' && name.length > 0 ? name : id,
    })
  }
  return models
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

// ---------------------------------------------------------------------------
// 鉴权 / 主机校验
// ---------------------------------------------------------------------------

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    if (trimmed.slice(0, eq) === name) return decodeURIComponent(trimmed.slice(eq + 1))
  }
  return undefined
}

function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return ''
  if (hostHeader.startsWith('[')) {
    const end = hostHeader.indexOf(']')
    return end === -1 ? hostHeader : hostHeader.slice(1, end)
  }
  return hostHeader.split(':')[0] ?? ''
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------

/** 会话打不开时，返回给客户端的形状：状态码 + 机器可读的原因 + 人话 */
interface OpenFailure {
  readonly status: 400 | 404 | 409 | 500
  readonly code: 'not-found' | 'busy' | 'corrupt' | 'error'
  readonly error: string
}

function isOpenFailure(value: SessionLog | OpenFailure): value is OpenFailure {
  return 'status' in value
}

export interface ServerDeps {
  readonly token: string
  readonly workspace: string
  /** 前端构建产物目录（dist/web）；不存在时回退到内置页面 */
  readonly distDir: string
  readonly version: string
  readonly store: SessionStore
  /** 客户端没有显式指定 sessionId 时用哪个 */
  readonly defaultSessionId: string
  /** 读设置。每次请求现读，改完立刻生效，不用重启。 */
  readonly loadSettings: () => Promise<Settings>
  readonly saveSettings: (settings: Settings) => Promise<void>
  /** 当前实际会用哪把 key（设置里的优先，其次环境变量） */
  readonly resolveApiKey: () => { key: string | null; source: ApiKeySource }
  /** 新建会话时的默认模型 */
  readonly defaultModel: () => string
  /** 环境变量里有没有 key —— 界面上要说清「你配的」和「环境变量给的」不是一回事 */
  readonly envKeyPresent: () => boolean
}

export function createServer(deps: ServerDeps): Hono {
  const startedAt = Date.now()
  const app = new Hono()

  /**
   * 每个会话的编排器（内存缓存）。编排器本身不做推理，只是把任务事件写进
   * 该会话的日志、并驱动子会话运行。进程重启后由编排器构造时的对账把未完成任务标成 UNKNOWN。
   */
  const orchestrators = new Map<string, Orchestrator>()
  const orchestratorFor = (log: SessionLog): Orchestrator => {
    const existing = orchestrators.get(log.sessionId)
    if (existing !== undefined) return existing
    const workspace = log.state.meta?.workspace ?? deps.workspace
    const created = createOrchestrator({
      store: deps.store,
      masterLog: log,
      masterWorkspace: workspace,
      worktreesRoot: join(deps.store.root, 'worktrees'),
      model: () => log.state.model ?? deps.defaultModel(),
      apiKey: () => deps.resolveApiKey().key,
    })
    orchestrators.set(log.sessionId, created)
    return created
  }

  const authorized = (c: Context): boolean => {
    const queryToken = c.req.query('t')
    if (queryToken !== undefined && safeEqual(queryToken, deps.token)) return true
    const cookieToken = readCookie(c.req.header('cookie'), COOKIE_NAME)
    return cookieToken !== undefined && safeEqual(cookieToken, deps.token)
  }

  const unauthorized = (c: Context): Response => c.json({ error: 'unauthorized' }, 401)

  /**
   * 解析本次请求要操作哪个会话，并打开它。
   *
   * 失败时**不返回 null**，而是把「为什么打不开」带上：不存在 / 被占用 / 内容损坏
   * 对用户是三件完全不同的事。以前一律吞成 null，于是「数据还在但打不开」
   * 被报成「会话不存在」，排查时没有任何下手的地方。
   */
  async function resolveLog(c: Context, explicit?: unknown): Promise<SessionLog | OpenFailure> {
    const fromBody = typeof explicit === 'string' && explicit.length > 0 ? explicit : undefined
    const sessionId = fromBody ?? c.req.query('sessionId') ?? deps.defaultSessionId
    if (sessionId.length === 0) {
      return { status: 400, code: 'not-found', error: '没有指定会话' }
    }
    try {
      return await deps.store.open(sessionId)
    } catch (err) {
      if (err instanceof SessionOpenError) {
        const status = err.code === 'not-found' ? 404 : err.code === 'busy' ? 409 : 500
        return { status, code: err.code, error: err.message }
      }
      return { status: 500, code: 'error', error: messageOf(err) }
    }
  }

  async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
    const declared = Number.parseInt(c.req.header('content-length') ?? '0', 10)
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new Error('请求体过大')
    }
    const text = await c.req.text()
    if (text.length > MAX_BODY_BYTES) throw new Error('请求体过大')
    if (text.trim().length === 0) return {}
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('请求体必须是一个 JSON 对象')
    }
    return parsed as Record<string, unknown>
  }

  // --- 防 DNS rebinding：Host 必须是本机 -----------------------------------
  app.use('*', async (c, next) => {
    const hostname = hostnameOf(c.req.header('host'))
    if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1') {
      return c.text(`拒绝的 Host 头: ${hostname || '(空)'}`, 403)
    }
    await next()
  })

  // --- 入口页：校验 token → 种 cookie → 返回前端 ---------------------------
  app.get('/', async (c) => {
    const queryToken = c.req.query('t')
    const tokenInQuery = queryToken !== undefined && safeEqual(queryToken, deps.token)
    const cookieToken = readCookie(c.req.header('cookie'), COOKIE_NAME)
    const viaCookie = cookieToken !== undefined && safeEqual(cookieToken, deps.token)

    if (!tokenInQuery && !viaCookie) {
      return c.text(
        '401 未授权。\n\n请使用启动时打印的完整地址访问（形如 http://127.0.0.1:<port>/?t=<token>）。',
        401,
      )
    }

    if (tokenInQuery) {
      c.header(
        'set-cookie',
        `${COOKIE_NAME}=${encodeURIComponent(deps.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
      )
      c.header('cache-control', 'no-store')
    }

    const built = await readBuiltIndex(deps.distDir)
    return c.html(built ?? fallbackPage(deps))
  })

  // --- 进程级状态（与具体会话无关） ----------------------------------------
  app.get('/api/state', (c) => {
    if (!authorized(c)) return unauthorized(c)
    const resolved = deps.resolveApiKey()
    return c.json({
      version: deps.version,
      /** 新建会话时的默认模型（会话自己的模型见 /api/session） */
      model: deps.defaultModel(),
      hasApiKey: resolved.key !== null,
      apiKeySource: resolved.source,
      workspace: deps.workspace,
      home: deps.store.root,
      defaultSessionId: deps.defaultSessionId,
      uptimeMs: Date.now() - startedAt,
      pid: process.pid,
      node: process.version,
      platform: process.platform,
    })
  })

  // --- 设置：读 ------------------------------------------------------------
  // 注意这里**永远不返回明文 key**，只返回"配没配、长什么样、从哪来的"。
  app.get('/api/settings', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    const resolved = deps.resolveApiKey()
    return c.json({
      hasApiKey: resolved.key !== null,
      apiKeyMasked: resolved.key === null ? null : maskApiKey(resolved.key),
      apiKeySource: resolved.source,
      defaultModel: deps.defaultModel(),
      home: deps.store.root,
      envKeyPresent: deps.envKeyPresent(),
    })
  })

  // --- 设置：写 ------------------------------------------------------------
  app.post('/api/settings', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const body = await readJsonBody(c)
      const current = await deps.loadSettings()

      let apiKey = current.apiKey
      if ('apiKey' in body) {
        const raw = body['apiKey']
        // 传空字符串 = 清掉；传字符串 = 设置；不传 = 不改动这一项
        if (raw === null || raw === '') apiKey = null
        else if (typeof raw === 'string') apiKey = raw.trim()
        else return c.json({ error: 'apiKey 必须是字符串或 null' }, 400)
      }

      let model = current.model
      if ('model' in body) {
        const raw = body['model']
        if (raw === null || raw === '') model = null
        else if (typeof raw === 'string') model = raw.trim()
        else return c.json({ error: 'model 必须是字符串或 null' }, 400)
      }

      await deps.saveSettings({ apiKey, model })
      const resolved = deps.resolveApiKey()
      return c.json({
        ok: true,
        hasApiKey: resolved.key !== null,
        apiKeyMasked: resolved.key === null ? null : maskApiKey(resolved.key),
        apiKeySource: resolved.source,
        defaultModel: deps.defaultModel(),
      })
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- 可选模型：能拿到就拉官方列表，拉不到就回退到预置的几个 ------------
  app.get('/api/models', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    const resolved = deps.resolveApiKey()
    if (resolved.key === null) {
      return c.json({
        source: 'preset',
        reason: '还没配置 API key，显示的是预置列表',
        models: PRESET_MODELS.map((m) => ({ id: m.id, name: m.name })),
      })
    }
    try {
      const response = await fetch(`${DEEPSEEK_BASE_URL}/models`, {
        headers: { authorization: `Bearer ${resolved.key}` },
        signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
      })
      if (!response.ok) {
        return c.json({
          source: 'preset',
          reason: `官方接口返回 ${response.status}，显示的是预置列表`,
          models: PRESET_MODELS.map((m) => ({ id: m.id, name: m.name })),
        })
      }
      const payload = (await response.json()) as { data?: unknown }
      const models = normalizeModels(payload.data)
      if (models.length === 0) {
        return c.json({
          source: 'preset',
          reason: '官方接口没有返回任何模型，显示的是预置列表',
          models: PRESET_MODELS.map((m) => ({ id: m.id, name: m.name })),
        })
      }
      return c.json({ source: 'api', models })
    } catch (err) {
      return c.json({
        source: 'preset',
        reason: `拉取官方列表失败（${messageOf(err)}），显示的是预置列表`,
        models: PRESET_MODELS.map((m) => ({ id: m.id, name: m.name })),
      })
    }
  })

  // --- 会话列表（按工作目录分组；扫描目录，不读索引文件） -----------------
  app.get('/api/sessions', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    const [sessions, workspaces] = await Promise.all([
      deps.store.list(),
      deps.store.listWorkspaces(),
    ])
    return c.json({ sessions, workspaces, defaultWorkspace: deps.workspace })
  })

  // --- 新建会话（工作目录可以指定；不指定就用启动时的那个） ---------------
  app.post('/api/sessions', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const body = await readJsonBody(c)
      const rawTitle = body['title']
      const title =
        typeof rawTitle === 'string' && rawTitle.trim().length > 0 ? rawTitle.trim() : '新会话'

      const rawWorkspace = body['workspace']
      let workspace = deps.workspace
      if (typeof rawWorkspace === 'string' && rawWorkspace.trim().length > 0) {
        workspace = resolve(rawWorkspace.trim())
      }

      const rawModel = body['model']
      const model =
        typeof rawModel === 'string' && rawModel.trim().length > 0
          ? rawModel.trim()
          : deps.defaultModel()

      const log = await deps.store.create(title, workspace, model)
      return c.json({ sessionId: log.sessionId, title, workspace, model })
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- 单个会话的状态（界面直接拿它渲染） ----------------------------------
  app.get('/api/session', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    const log = await resolveLog(c)
    if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)

    const state = log.state
    return c.json({
      sessionId: log.sessionId,
      lastSeq: log.lastSeq,
      title: state.meta?.title ?? null,
      workspace: state.meta?.workspace ?? null,
      createdAt: state.meta?.createdAt ?? null,
      openTurn: state.openTurn,
      lastStep: state.lastStep,
      sandboxMode: state.sandboxMode,
      /** 这个会话当前用哪个模型。null = 会话里还没记过（老会话），界面回落到默认值。 */
      model: state.model,
      /** 新建这个会话时进程的默认模型，供上面为 null 时兜底 */
      defaultModel: deps.defaultModel(),
      messages: state.messages,
      /** 任务账本（只读投影；编排层写入的是 task/* 事件） */
      tasks: Object.values(state.tasks),
      /** 等待用户决定的审批请求（approval/request 之后还没收到 approval/decision 的） */
      pendingApprovals: Object.values(state.approvals)
        .filter((approval) => approval.decision === null)
        .map((approval) => ({
          requestId: approval.requestId,
          target: approval.target,
          args: approval.args,
        })),
      /** 主控给用户看的待办清单（todo/update 事件投影） */
      todos: state.todos,
    })
  })

  // --- 换这个会话的模型 ---------------------------------------------------
  app.post('/api/session/model', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const body = await readJsonBody(c)
      const raw = body['model']
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        return c.json({ error: 'model 不能为空' }, 400)
      }
      const model = raw.trim()

      const log = await resolveLog(c, body['sessionId'])
      if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)

      // 记成事件而不是只改设置：这句话是哪个模型答的，属于历史，不能被后来的改动追认
      const event = log.append('model/change', { model, by: 'user' })
      return c.json({ sessionId: log.sessionId, model, seq: event.seq })
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- 切换这个会话的权限模式（默认只读；可写必须显式开启） -----------------
  app.post('/api/session/sandbox', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const body = await readJsonBody(c)
      const raw = body['mode']
      const allowed: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']
      if (typeof raw !== 'string' || !allowed.includes(raw as SandboxMode)) {
        return c.json({ error: 'mode 只能是 read-only / workspace-write / danger-full-access' }, 400)
      }
      const mode = raw as SandboxMode
      const log = await resolveLog(c, body['sessionId'])
      if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)
      const event = log.append('sandbox/mode', { mode })
      return c.json({ sessionId: log.sessionId, mode, seq: event.seq })
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- 审批：允许 / 拒绝（会话内总是允许） ----------------------------------
  app.post('/api/approval', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const body = await readJsonBody(c)
      const requestId = body['requestId']
      if (typeof requestId !== 'string' || requestId.length === 0) {
        return c.json({ error: 'requestId 不能为空' }, 400)
      }
      const decision = body['decision']
      if (decision !== 'allow' && decision !== 'deny') {
        return c.json({ error: 'decision 只能是 allow 或 deny' }, 400)
      }
      const scope = body['scope'] === 'session' ? 'session' : 'once'

      const log = await resolveLog(c, body['sessionId'])
      if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)

      const existing = log.state.approvals[requestId]
      if (existing === undefined) return c.json({ error: '没有这个审批请求' }, 404)
      if (existing.decision !== null) return c.json({ error: '这个审批请求已经处理过了', code: 'decided' }, 409)

      const event = log.append('approval/decision', { requestId, decision, scope })
      return c.json({ sessionId: log.sessionId, requestId, decision, scope, seq: event.seq })
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- 目录浏览器：列出会话工作区内的一个目录 --------------------------------
  app.get('/api/fs/list', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const log = await resolveLog(c, c.req.query('sessionId'))
      if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)
      const workspace = log.state.meta?.workspace ?? deps.workspace
      const requested = c.req.query('path') ?? '.'
      const listed = await listWorkspaceDirectory(workspace, requested)
      if (!listed.ok) return c.json({ error: listed.message, code: listed.code }, 400)
      return c.json(listed.value)
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- 提交一条用户消息（只记录，不回答） ---------------------------------
  app.post('/api/message', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const body = await readJsonBody(c)
      const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
      if (text.length === 0) return c.json({ error: 'text 不能为空' }, 400)

      const log = await resolveLog(c, body['sessionId'])
      if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)

      if (isBusy(log.sessionId)) {
        return c.json({ error: '这个会话正在回答上一条。', code: 'busy' }, 409)
      }

      const event = log.append('user/message', { text, mode: 'send' })
      return c.json({ sessionId: log.sessionId, seq: event.seq })
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- 让模型回答（真正调模型的那一步） -----------------------------------
  //
  // 刻意**不在这个响应里回流式内容**：文字通过已经开着的那条 SSE 连接推。
  // 这样"回答"和"怎么看回答"就是两件事，界面刷新、开第二个标签页都不用特殊照顾。
  app.post('/api/turn', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const body = await readJsonBody(c)
      const log = await resolveLog(c, body['sessionId'])
      if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)

      if (isBusy(log.sessionId)) {
        return c.json({ error: '这个会话正在回答上一条。', code: 'busy' }, 409)
      }

      const model = log.state.model ?? deps.defaultModel()
      const workspace = log.state.meta?.workspace ?? deps.workspace
      const orchestrator = orchestratorFor(log)
      const handle = startTurn({
        log,
        model,
        workspace,
        apiKey: () => deps.resolveApiKey().key,
        systemPrompt: MASTER_SYSTEM_PROMPT,
        tools: toolSpecs('master'),
        audience: 'master',
        agentHome: deps.store.root,
        approval: (request, signal) => requestApprovalOnLog(log, request, signal),
        orchestrator,
      })

      // 不去等它结束：进度走 SSE。这里只回一个"已经开始了"。
      void handle.finished().catch(() => undefined)

      return c.json({ sessionId: log.sessionId, turn: handle.turn, model: handle.model })
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- 停止正在回答的这一轮 -----------------------------------------------
  app.post('/api/turn/abort', async (c) => {
    if (!authorized(c)) return unauthorized(c)
    try {
      const body = await readJsonBody(c)
      const log = await resolveLog(c, body['sessionId'])
      if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)

      const aborted = abortSession(log.sessionId)
      return c.json({ sessionId: log.sessionId, aborted })
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400)
    }
  })

  // --- SSE：服务端 → 浏览器 的单向事件流 -----------------------------------
  app.get('/events', async (c) => {
    if (!authorized(c)) return unauthorized(c)

    const log = await resolveLog(c)
    if (isOpenFailure(log)) return c.json({ error: log.error, code: log.code }, log.status)

    // EventSource 重连时会自动带上 Last-Event-ID；缺省表示"我什么都没有"。
    const rawLastEventId = c.req.header('last-event-id')
    const after =
      rawLastEventId === undefined ? 0 : Number.parseInt(rawLastEventId, 10)
    if (!Number.isInteger(after) || after < 0) {
      return c.text('400 Last-Event-ID 不合法', 400)
    }

    // 客户端说"我收到第 N 号了"，但这里根本没那么多条 —— 必须明确告诉他，
    // 不能静默补发 0 条了事。静默的后果是页面停在旧内容上、看起来一切正常，
    // 而用户只会觉得"历史没了"，连个能查的线索都没有。
    if (after > log.lastSeq) {
      return c.json(
        {
          error:
            `客户端声称已收到第 ${after} 号事件，但会话只到第 ${log.lastSeq} 号。` +
            '这通常意味着会话文件被截断过，或客户端记错了位置。请从 0 号重新拉取。',
          code: 'stale-cursor',
          lastSeq: log.lastSeq,
        },
        400,
      )
    }

    c.header('cache-control', 'no-cache, no-transform')
    c.header('x-accel-buffering', 'no')

    return streamSSE(c, async (stream) => {
      let closed = false
      let resolveClosed: () => void = () => {}
      const closedPromise = new Promise<void>((res) => {
        resolveClosed = res
      })

      let unsubscribe: () => void = () => {}
      let unsubscribeLive: () => void = () => {}

      const send = async (event: RawEvent): Promise<void> => {
        if (closed) return
        try {
          await stream.writeSSE({
            event: 'session',
            id: String(event.seq),
            data: JSON.stringify(event),
          })
        } catch {
          closed = true
          unsubscribe()
          resolveClosed()
        }
      }

      /**
       * 推一条**实时**增量（模型正在吐的字）。
       *
       * 刻意带一个 `live:` 前缀的 id：EventSource 会把 `id:` 记成 Last-Event-ID 并在重连时回传，
       * 而这里的两套序号（日志的 seq 和实时流的 seq）根本不是一回事。
       * 前缀就是那道防呆 —— 万一哪天有人拿它当补发位置用，服务端能一眼看出这是实时序号并拒绝，
       * 而不是静默补发一堆乱七八糟的东西。
       */
      const sendLive = async (event: unknown): Promise<void> => {
        if (closed) return
        try {
          await stream.writeSSE({
            event: 'live',
            id: `live:${String((event as { seq?: number }).seq ?? 0)}`,
            data: JSON.stringify(event),
          })
        } catch {
          closed = true
          unsubscribe()
          unsubscribeLive()
          resolveClosed()
        }
      }

      // 第 1 步：先订阅。此刻起产生的新事件全部进 queue —— 一条都不会丢。
      //
      // 天真的写法是"先补发历史、再订阅"，那样在补发期间产生的事件会掉进缝隙里，
      // 而且永远找不回来。这是重连逻辑最容易写错的地方。
      let ready = false
      const queue: RawEvent[] = []
      unsubscribe = log.subscribe((event) => {
        if (!ready) {
          queue.push(event)
          return
        }
        void send(event)
      })

      // 实时增量不进队列：它没有"补发"这回事，连上的那一刻能收到多少算多少。
      // 已经结束了的那一轮，它的定稿会以普通会话事件的形式补发过来。
      unsubscribeLive = attachLive(log.sessionId, (event) => {
        if (!ready) return
        void sendLive(event)
      })

      stream.onAbort(() => {
        closed = true
        unsubscribe()
        unsubscribeLive()
        resolveClosed()
      })

      // 第 2 步：握手，告诉对方现在到哪儿了
      await stream.writeSSE({
        event: 'hello',
        id: String(log.lastSeq),
        data: JSON.stringify({
          sessionId: log.sessionId,
          lastSeq: log.lastSeq,
          replayFrom: after,
          title: log.state.meta?.title ?? null,
          workspace: log.state.meta?.workspace ?? null,
          version: deps.version,
          model: log.state.model ?? deps.defaultModel(),
          hasApiKey: deps.resolveApiKey().key !== null,
          uptimeMs: Date.now() - startedAt,
        }),
      })

      // 第 3 步：补发缺的历史。
      // log.after() 返回的是快照副本，且它与上面的 subscribe 之间没有 await，
      // 所以 queue 此刻必然还是空的 —— 不存在重复发送的可能。
      const missed = log.after(after)
      let sentUpTo = after
      for (const event of missed) {
        await send(event)
        sentUpTo = event.seq
      }

      // 第 4 步：排空缓冲，然后**同步**切到直通模式。
      // 循环与 ready=true 之间不能有 await，否则那一刻到达的事件会插到队首之前。
      for (;;) {
        const batch = queue.splice(0, queue.length)
        if (batch.length === 0) break
        for (const event of batch) {
          if (event.seq <= sentUpTo) continue // 防御性去重
          await send(event)
          sentUpTo = event.seq
        }
      }
      ready = true

      await closedPromise
    })
  })

  // --- 静态资源（前端构建产物） -------------------------------------------
  // 刻意不做鉴权：这些是构建出来的 JS/CSS，没有数据；而首次加载时
  // <script src> 无法携带 token，强行鉴权只会制造「页面能开但 JS 401」的坑。
  app.get('*', async (c) => {
    const pathname = decodeURIComponent(new URL(c.req.url).pathname)
    const root = resolve(deps.distDir)
    const filePath = resolve(join(root, pathname))

    if (filePath !== root && !filePath.startsWith(root + sep)) {
      return c.text('403 路径越界', 403)
    }

    try {
      const body = await readFile(filePath)
      const type = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
      const immutable = pathname.startsWith('/assets/')
      // 复制进一个普通 ArrayBuffer 支撑的视图，避免 Buffer 的底层类型差异
      const bytes = new Uint8Array(body)
      return c.newResponse(bytes, 200, {
        'content-type': type,
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      })
    } catch {
      return c.text('404 未找到', 404)
    }
  })

  return app
}

async function readBuiltIndex(distDir: string): Promise<string | null> {
  try {
    return await readFile(join(distDir, 'index.html'), 'utf8')
  } catch {
    return null
  }
}

/**
 * 内置页面：`dist/web` 不存在时使用。
 *
 * 它同时兼任两个角色：
 *   - 诊断页：`npm start` 在前端没构建时依然可验证
 *   - **S2 的最小可用界面**：能打字、能看见事件流、刷新不丢
 *     （真正的 React 界面是 S2.5，会替换掉它当首页，它则降级到 /diag）
 */
function fallbackPage(deps: ServerDeps): string {
  const boot = JSON.stringify({
    sessionId: deps.defaultSessionId,
    version: deps.version,
    model: deps.defaultModel(),
    hasApiKey: deps.resolveApiKey().key !== null,
    workspace: deps.workspace,
  })

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: flex; flex-direction: column;
         background: #0b0d10; color: #e6e9ee;
         font: 14px/1.6 ui-sans-serif, system-ui, "Segoe UI", "Microsoft YaHei", sans-serif; }
  header { padding: 12px 20px; border-bottom: 1px solid #232932; display: flex;
           align-items: center; gap: 12px; flex: none; }
  header h1 { font-size: 14px; margin: 0; font-weight: 600; }
  .muted { color: #8b939e; font-size: 12px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .grow { margin-left: auto; display: flex; align-items: center; gap: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #f1c40f; flex: none; }
  .dot.open { background: #2ecc71; } .dot.closed { background: #e74c3c; }
  main { flex: 1; overflow-y: auto; padding: 20px; }
  .wrap { max-width: 760px; margin: 0 auto; }
  .msg { padding: 10px 14px; border-radius: 10px; margin-bottom: 10px; border: 1px solid #232932; }
  .msg.user { background: #172033; border-color: #24344f; }
  .msg.assistant { background: #12151a; }
  .msg .role { font-size: 11px; color: #8b939e; margin-bottom: 4px; }
  .msg pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: inherit; }
  .msg pre + pre { margin-top: 6px; }
  /* 思考过程：折起来，别抢正文的位置 */
  .think { margin: 6px 0; border-left: 2px solid #232932; padding-left: 10px; }
  .think summary { cursor: pointer; font-size: 12px; color: #8b939e; }
  .think pre { color: #8b939e; font-size: 12px; }
  form { flex: none; border-top: 1px solid #232932; padding: 14px 20px; }
  .inputrow { max-width: 760px; margin: 0 auto; display: flex; gap: 10px; }
  input[type=text] { flex: 1; background: #12151a; color: inherit; border: 1px solid #2a313b;
                     border-radius: 8px; padding: 10px 12px; font: inherit; }
  input[type=text]:focus { outline: none; border-color: #3b6ea5; }
  button { background: #2b6cb0; color: #fff; border: none; border-radius: 8px;
           padding: 10px 18px; font: inherit; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .empty { color: #8b939e; text-align: center; padding: 48px 0; }
  .note { margin-top: 18px; padding: 12px 14px; border-radius: 8px; background: #171b21;
          color: #8b939e; font-size: 12px; }
</style>
</head>
<body>
<header>
  <h1>Agent</h1>
  <span class="muted mono" id="session"></span>
  <span class="grow">
    <span class="dot" id="dot"></span>
    <span class="muted" id="status">连接中…</span>
    <span class="muted mono" id="seq">seq —</span>
  </span>
</header>

<main>
  <div class="wrap">
    <div id="list"><div class="empty">还没有消息。在下面输入一句话试试。</div></div>
    <div class="note" id="note"></div>
  </div>
</main>

<form id="form">
  <div class="inputrow">
    <input type="text" id="text" placeholder="说点什么…（S2 只是回声，模型还没接上）" autocomplete="off">
    <button type="submit" id="send">发送</button>
  </div>
</form>

<script>
  const boot = ${boot};
  const $ = (id) => document.getElementById(id);
  const list = $('list'), dot = $('dot'), status = $('status'), seqEl = $('seq');
  const input = $('text'), sendBtn = $('send');

  $('session').textContent = boot.sessionId;
  $('note').textContent = '内置页面（dist/web 未构建）。事件日志：' + boot.workspace;

  // 这张页面**不自己算**"现在有哪些消息"，而是每次事件到达就重新问一次服务端。
  // 理由和 React 界面完全一样：投影逻辑只能有一份（AGENTS.md 硬约束 3）。
  const fingerprint = { value: '' };

  function render(d) {
    // 内容没变就不重画，避免每次增量都重建整个列表（会打断用户的选中和滚动）
    const print = JSON.stringify(d.messages || []);
    if (print === fingerprint.value) return;
    fingerprint.value = print;

    list.textContent = '';
    const messages = d.messages || [];
    if (messages.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '还没有消息。在下面输入一句话试试。';
      list.append(empty);
      return;
    }

    for (const m of messages) {
      const el = document.createElement('div');
      el.className = 'msg ' + (m.role === 'user' ? 'user' : 'assistant');
      const role = document.createElement('div');
      role.className = 'role';
      role.textContent = (m.role === 'user' ? '你' : '助手') + ' · seq ' + m.eventSeq;
      el.append(role);

      if (m.role === 'user') {
        const pre = document.createElement('pre');
        pre.textContent = m.text;
        el.append(pre);
      } else if (m.role === 'assistant') {
        for (const block of m.blocks || []) {
          if (block.kind === 'thinking') {
            const d2 = document.createElement('details');
            d2.className = 'think';
            const s = document.createElement('summary');
            s.textContent = '思考过程';
            const pre = document.createElement('pre');
            pre.textContent = block.text;
            d2.append(s, pre);
            el.append(d2);
          } else {
            const pre = document.createElement('pre');
            pre.textContent = block.text;
            el.append(pre);
          }
        }
      }
      list.append(el);
    }
    seqEl.textContent = 'seq ' + (d.lastSeq || 0);
  }

  function refresh() {
    return fetch('/api/session?sessionId=' + encodeURIComponent(boot.sessionId))
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          showProblem('打不开这个会话：' + (d.error || r.status));
          return;
        }
        render(d);
      })
      .catch((err) => showProblem('打不开这个会话：' + err));
  }

  function showProblem(text) {
    const note = $('note');
    note.textContent = text;
    note.style.color = '#e6a23c';
  }

  // 正在回答的那段：**不是**日记内容，是模型正在吐的字。定稿一到就清掉。
  let liveText = '';
  let liveThinking = '';

  function renderLive() {
    const existing = document.getElementById('live');
    if (existing) existing.remove();
    if (liveText.length === 0 && liveThinking.length === 0) return;

    const el = document.createElement('div');
    el.className = 'msg assistant';
    el.id = 'live';
    const role = document.createElement('div');
    role.className = 'role';
    role.textContent = '助手 · 正在回答…';
    el.append(role);
    if (liveThinking.length > 0) {
      const d = document.createElement('details');
      d.className = 'think';
      const s = document.createElement('summary');
      s.textContent = '思考过程';
      const pre = document.createElement('pre');
      pre.textContent = liveThinking;
      d.append(s, pre);
      el.append(d);
    }
    if (liveText.length > 0) {
      const pre = document.createElement('pre');
      pre.textContent = liveText;
      el.append(pre);
    }
    list.append(el);
    window.scrollTo(0, document.body.scrollHeight);
  }

  // 先把已有内容画出来（这就是「刷新还在」的来源），再用 SSE 接住之后的东西。
  refresh();

  const es = new EventSource('/events?sessionId=' + encodeURIComponent(boot.sessionId));
  es.addEventListener('open', () => { dot.className = 'dot open'; status.textContent = '已连接'; });
  es.addEventListener('error', () => { dot.className = 'dot closed'; status.textContent = '已断开（自动重连）'; });
  es.addEventListener('hello', (e) => {
    const d = JSON.parse(e.data);
    seqEl.textContent = 'seq ' + d.lastSeq;
    refresh();
  });
  es.addEventListener('session', (e) => {
    const d = JSON.parse(e.data);
    seqEl.textContent = 'seq ' + d.seq;
    // 定稿到了：清掉临时内容，改为以服务端算出来的为准
    liveText = '';
    liveThinking = '';
    renderLive();
    refresh();
  });
  es.addEventListener('live', (e) => {
    let d;
    try { d = JSON.parse(e.data); } catch { return; }
    if (d.kind === 'turn/start') {
      liveText = '';
      liveThinking = '';
      status.textContent = '正在回答…';
    } else if (d.kind === 'turn/delta') {
      if (typeof d.text === 'string') liveText += d.text;
      if (typeof d.thinking === 'string') liveThinking += d.thinking;
    } else if (d.kind === 'turn/end') {
      status.textContent = d.reason === 'aborted' ? '已停止' : '已连接';
      return;
    } else if (d.kind === 'turn/error') {
      showProblem(d.message);
      return;
    }
    renderLive();
  });

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    sendBtn.disabled = true;
    try {
      await fetch('/api/message', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: boot.sessionId, text }),
      });
      input.value = '';
      await refresh();
      // 记完再让模型回答。回答失败不影响"你的话已经记下了"。
      await fetch('/api/turn', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: boot.sessionId }),
      });
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
  });
</script>
</body>
</html>`
}
