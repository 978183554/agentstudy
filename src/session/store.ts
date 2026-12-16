/**
 * 存储层（S2 的最小形态）：把会话事件写成 JSONL，并能读回来。
 *
 * 目录结构（默认 ~/.agent，可用 AGENT_HOME 覆盖）：
 *
 *   <root>/sessions/<sessionId>.jsonl   一行一个事件；第一行必须是 session/meta
 *   <root>/sessions/<sessionId>.lock    含 pid，防两个进程同时写同一个会话
 *
 * 三个刻意的设计决定：
 *
 * 1. **不建索引文件。** 会话列表 = 扫描目录 + 读每个文件的第一行。
 *    多一个索引就是多一个真相源，它和日志不同步的那天就完了（AGENTS.md 硬约束 3）。
 *    以后真慢了，加的也应该是**派生**索引（可从日志重建），不是真相源。
 *
 * 2. **写是同步的。** 单条事件只有几百字节，`writeSync` 大约几十微秒，却换来一条很强的不变式：
 *    **内存里的每一条事件，都已经在磁盘上了。** 进程被强杀也不会丢尾巴，因此不需要
 *    "写队列 + flush" 那一套，也不需要面对「内存领先磁盘」这种两个真相源的局面。
 *    （如果将来单条事件大到毫秒级，再回来重新评估这个决定。）
 *
 * 3. **半行要截断，坏行要报错。** 被 kill -9 的文件尾部可能是半行 JSON —— 那是预期的，
 *    丢弃并把文件截到最后一条完整记录，否则下一次追加会永久污染文件。
 *    但中间出现坏行、序号断号、出现不认识的事件类型 —— 那都不该发生，必须**大声失败**，
 *    因为静默跳过会重建出一个错误的会话，比崩溃危险得多。
 */

import { randomBytes } from 'node:crypto'
import { readFileSync, writeSync } from 'node:fs'
import {
  appendFile,
  mkdir,
  open as openFile,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { warn } from '../log/log.ts'
import { createLog, type EventSink, type SessionLog } from './log.ts'
import { KNOWN_EVENT_TYPES, type RawEvent, type SessionMetaData } from './types.ts'

export interface SessionSummary {
  readonly sessionId: string
  readonly title: string
  readonly createdAt: number
  /** 文件最后修改时间 */
  readonly updatedAt: number
  /** 这个会话在哪个目录干活（新建时定下，之后不跟着启动参数变） */
  readonly workspace: string
  /** 当前用哪个模型；从没换过时为 null */
  readonly model: string | null
}

/** 按工作目录归并后的一组会话。左侧列表就是按它分组的。 */
export interface WorkspaceGroup {
  readonly workspace: string
  readonly sessions: readonly SessionSummary[]
  readonly updatedAt: number
}

/**
 * 会话打不开的三种原因。分开是有实际意义的：它们对用户的含义完全不同。
 *
 *   - 不存在：文件真的没了
 *   - 被占用：文件好好的，只是另一个进程正开着它 —— 数据一个字都没少
 *   - 内容损坏：文件在，数据也在，只是加载路径按「宁可报错不可静默跳过」的规矩拒绝了它
 *
 * 以前这三件事在外面看起来一模一样（都是「会话不存在」），
 * 于是「数据还在但打不开」会被误报成「数据没了」，排查时完全没有下手的地方。
 */
export type SessionOpenFailure = 'not-found' | 'busy' | 'corrupt'

export class SessionOpenError extends Error {
  readonly code: SessionOpenFailure

  constructor(code: SessionOpenFailure, message: string) {
    super(message)
    this.name = 'SessionOpenError'
    this.code = code
  }
}

export interface SessionStore {
  readonly root: string
  readonly sessionsDir: string
  list(): Promise<readonly SessionSummary[]>
  /** 会话按工作目录分组，组内按最近改动排序 —— 左侧列表直接用 */
  listWorkspaces(): Promise<readonly WorkspaceGroup[]>
  create(title: string, workspace: string, model?: string | null): Promise<SessionLog>
  /** 往会话里追加一条「换模型」；会话不存在时抛错 */
  setModel(sessionId: string, model: string): Promise<void>
  open(sessionId: string): Promise<SessionLog>
  /** 最近改动过的会话 id；一个会话都没有时返回 null */
  mostRecent(): Promise<string | null>
  /** 释放锁、关闭句柄 */
  closeAll(): Promise<void>
}

interface OpenedSession {
  readonly log: SessionLog
  readonly handle: FileHandle
  readonly lockPath: string
}

export async function openStore(root: string): Promise<SessionStore> {
  const sessionsDir = join(root, 'sessions')
  await mkdir(sessionsDir, { recursive: true })

  const opened = new Map<string, OpenedSession>()

  async function attach(sessionId: string, existing: readonly RawEvent[]): Promise<SessionLog> {
    const path = sessionPath(sessionsDir, sessionId)
    const lockPath = await acquireLock(sessionsDir, sessionId)
    const handle = await openFile(path, 'a')

    const sink: EventSink = (event) => {
      // 同步写。文件以 'a' 打开，writeSync 直接追加到末尾。
      // 故意不吞异常：写不进去就必须让调用方知道，否则内存和磁盘会悄悄分叉。
      writeSync(handle.fd, `${JSON.stringify(event)}\n`)
    }

    const log = createLog(sessionId, existing, sink)
    opened.set(sessionId, { log, handle, lockPath })
    return log
  }

  async function releaseAll(): Promise<void> {
    for (const session of opened.values()) {
      await session.handle.close().catch(() => undefined)
      await rm(session.lockPath, { force: true }).catch(() => undefined)
    }
    opened.clear()
  }

  const store: SessionStore = {
    root,
    sessionsDir,

    async list(): Promise<readonly SessionSummary[]> {
      const entries = await readdir(sessionsDir).catch(() => [] as string[])
      const summaries: SessionSummary[] = []

      for (const entry of entries) {
        if (!entry.endsWith('.jsonl')) continue
        const path = join(sessionsDir, entry)
        const sessionId = entry.slice(0, -'.jsonl'.length)
        try {
          const [firstLine, info] = await Promise.all([readFirstLine(path), stat(path)])
          if (firstLine === null) continue
          const meta = parseMeta(firstLine)
          summaries.push({
            sessionId,
            title: meta?.title ?? '(无标题)',
            createdAt: meta?.createdAt ?? info.mtimeMs,
            updatedAt: info.mtimeMs,
            workspace: meta?.workspace ?? '',
            model: modelOfSession(path),
          })
        } catch {
          // 单个文件坏了不能拖垮整个列表
          warn('读取会话摘要失败，已跳过', { sessionId })
        }
      }

      return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
    },

    async listWorkspaces(): Promise<readonly WorkspaceGroup[]> {
      const summaries = await store.list()
      const groups = new Map<string, SessionSummary[]>()

      for (const summary of summaries) {
        const key = summary.workspace.length > 0 ? summary.workspace : '(未记录工作目录)'
        const bucket = groups.get(key)
        if (bucket === undefined) groups.set(key, [summary])
        else bucket.push(summary)
      }

      return [...groups.entries()]
        .map(([workspace, sessions]) => ({
          workspace,
          sessions,
          // 组的位置由组里最新的那个会话决定
          updatedAt: sessions.reduce((max, s) => Math.max(max, s.updatedAt), 0),
        }))
        .sort((a, b) => b.updatedAt - a.updatedAt)
    },

    async create(title: string, workspace: string, model?: string | null): Promise<SessionLog> {
      const sessionId = newSessionId()
      const log = await attach(sessionId, [])

      // 第一条必须是 meta：会话列表靠它，不另建索引
      log.append('session/meta', {
        sessionId,
        title,
        createdAt: Date.now(),
        workspace,
      })

      // 第二条记下这个会话从哪个模型开始。记录**当时**的选择，而不是「以后跟着设置走」——
      // 否则改了默认模型，所有历史会话都会被追认成用新模型答的，那是伪造历史。
      if (typeof model === 'string' && model.length > 0) {
        log.append('model/change', { model, by: 'default' })
      }

      return log
    },

    async setModel(sessionId: string, model: string): Promise<void> {
      const log = await store.open(sessionId)
      log.append('model/change', { model, by: 'user' })
    },

    async open(sessionId: string): Promise<SessionLog> {
      const cached = opened.get(sessionId)
      if (cached !== undefined) return cached.log

      const path = sessionPath(sessionsDir, sessionId)
      // 读取路径抛出的两类错误在这里就被区分开：文件不存在 vs 内容坏了。
      // attach 里唯一会因「别人占着」而失败的是取锁那一步，所以只把它的错误翻译过来，
      // 别的失败（比如权限不足）原样抛出，不许被伪装成「被占用」。
      const existing = await loadEvents(path, sessionId)
      try {
        return await attach(sessionId, existing)
      } catch (err) {
        if (err instanceof SessionOpenError) throw err
        throw new SessionOpenError('busy', err instanceof Error ? err.message : String(err))
      }
    },

    async mostRecent(): Promise<string | null> {
      const summaries = await store.list()
      return summaries[0]?.sessionId ?? null
    },

    closeAll: releaseAll,
  }

  return store
}

// ---------------------------------------------------------------------------
// 读取与校验
// ---------------------------------------------------------------------------

function sessionPath(sessionsDir: string, sessionId: string): string {
  return join(sessionsDir, `${sessionId}.jsonl`)
}

/**
 * 读出一个会话的全部事件，并对文件做完整性校验。
 *
 * 唯一允许容忍的损坏是**文件尾部不完整**—— 那是进程被强杀的预期痕迹。
 *
 * 判断「不完整」的依据是**内容能不能解析**，不是**有没有换行**。
 * 这个区别是必须的：写一条记录只有一次写盘动作，正常情况下 JSON 和换行一起落盘，
 * 但进程恰好死在两者之间时，文件尾部会留下一条**内容完全正确、只差一个换行**的记录。
 * 如果拿「有没有换行」当判据，这条本来能完整救回来的记录会被当成半行删掉 ——
 * 那是丢数据，不是修复。所以这里对每一行一视同仁：能解析就收下，解析不了才截断。
 */
async function loadEvents(path: string, sessionId: string): Promise<readonly RawEvent[]> {
  const raw = await readFile(path, 'utf8').catch((err: unknown) => {
    if (isNotFound(err)) return null
    throw err
  })

  if (raw === null) {
    throw new SessionOpenError('not-found', `会话文件不存在: ${path}`)
  }

  // "a\nb\n".split("\n") -> [a, b, ""]    末尾元素恒为空串
  // "a\nb"  .split("\n") -> [a, b]        末尾元素可能就是那条记录
  const lines = raw.split('\n')
  const lastIndex = lines.length - 1

  const events: RawEvent[] = []
  /** 尾部那条记录不完整时，从这一行开始（含）要截掉 */
  let truncateFromLine: number | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''

    // 正常结束的文件最后一项恒为空串，跳过
    if (i === lastIndex && line.length === 0) break

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      if (i === lastIndex) {
        // 只有最后一行允许解析失败：那是被强杀留下的半行，截掉即可
        truncateFromLine = i
        break
      }
      throw new SessionOpenError(
        'corrupt',
        `会话文件第 ${i + 1} 行不是合法 JSON，拒绝加载（${path}）。` +
          '中间行损坏意味着日志已经不完整，静默跳过会重建出错误的会话。',
      )
    }

    const event = parsed as RawEvent

    if (typeof event.seq !== 'number' || typeof event.type !== 'string') {
      throw new SessionOpenError(
        'corrupt',
        `会话文件第 ${i + 1} 行缺少 seq 或 type，拒绝加载（${path}）`,
      )
    }

    if (!KNOWN_EVENT_TYPES.has(event.type) && event.ignorable !== true) {
      throw new SessionOpenError(
        'corrupt',
        `会话文件第 ${i + 1} 行的事件类型 "${event.type}" 本版本不认识，且未标记 ignorable，拒绝加载（${path}）。` +
          '这通常意味着这个会话是更新的版本写的。',
      )
    }

    const expected = events.length + 1
    if (event.seq !== expected) {
      throw new SessionOpenError(
        'corrupt',
        `会话文件序号不连续：第 ${i + 1} 行是 ${event.seq}，期望 ${expected}（${path}）`,
      )
    }

    events.push(event)
  }

  if (truncateFromLine !== null) {
    const dropped = lines[truncateFromLine] ?? ''
    const keep = truncateFromLine > 0 ? `${lines.slice(0, truncateFromLine).join('\n')}\n` : ''
    await truncate(path, Buffer.byteLength(keep, 'utf8'))
    warn('会话文件尾部有一条写坏的记录（进程可能被强杀过），已截断', {
      sessionId,
      droppedBytes: Buffer.byteLength(dropped, 'utf8'),
      keptEvents: events.length,
    })
  } else if (raw.length > 0 && !raw.endsWith('\n')) {
    // 尾部那条记录本身是好的，只是少了结尾换行（进程恰好死在两次写盘之间）。
    // 内容已经收下了，但**文件必须补上这个换行**：否则下一次追加会直接接在这条记录
    // 屁股后面，把两条记录粘成一条谁都不认识的坏行 —— 那是真损坏，不可逆。
    // 注意这里只动换行，绝不重写已有内容。
    await appendFile(path, '\n', 'utf8')
  }

  return events
}

/** 只读文件开头一小段来拿第一行，避免为了标题把整个会话读进内存 */
async function readFirstLine(path: string): Promise<string | null> {
  const handle = await openFile(path, 'r')
  try {
    const buffer = Buffer.alloc(64 * 1024)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead === 0) return null
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    const newline = text.indexOf('\n')
    return newline === -1 ? text : text.slice(0, newline)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

function parseMeta(line: string): SessionMetaData | null {
  try {
    const parsed = JSON.parse(line) as RawEvent
    if (parsed.type !== 'session/meta') return null
    return parsed.data as SessionMetaData
  } catch {
    return null
  }
}

/**
 * 从会话文件里找出「现在用的是哪个模型」，也就是最后一条 model/change。
 *
 * 为什么要读整个文件而不是像标题那样只读开头：模型可以中途换，只有最后一条才算数。
 * 代价是列会话时要多读一遍文件 —— 会话还不多的时候这远好过**多存一份真相源**。
 * 真到了几千个会话拖慢列表的那天，该加的是一个可以从日志重建的派生索引，
 * 而不是一份独立维护的「当前模型」字段（那份字段和日志不同步的那天就完了）。
 */
function modelOfSession(path: string): string | null {
  let lines: string[]
  try {
    lines = readFileSync(path, 'utf8').split('\n')
  } catch {
    return null
  }

  let model: string | null = null
  for (const line of lines) {
    // 第一行的 meta 不可能是 model/change，快速跳过，别为它做 JSON 解析
    if (line.length === 0 || !line.includes('"model/change"')) continue
    try {
      const parsed = JSON.parse(line) as RawEvent
      if (parsed.type !== 'model/change') continue
      const data = parsed.data as { model?: unknown }
      if (typeof data.model === 'string' && data.model.length > 0) model = data.model
    } catch {
      // 坏行交给真正加载会话的那条路径去报错；列个表而已，不在这里炸
    }
  }

  return model
}

function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ENOENT'
}

// ---------------------------------------------------------------------------
// 进程锁
// ---------------------------------------------------------------------------

/**
 * 同一个会话只允许一个写入者。
 *
 * 没有这个的话，`npm start` 起两次、两个进程写同一个 .jsonl，必然写出交错坏行 ——
 * 而且损坏是不可逆的。
 */
async function acquireLock(sessionsDir: string, sessionId: string): Promise<string> {
  const lockPath = join(sessionsDir, `${sessionId}.lock`)

  let holderPid: number | null = null
  try {
    const raw = (await readFile(lockPath, 'utf8')).trim()
    const parsed = Number.parseInt(raw, 10)
    if (Number.isInteger(parsed)) holderPid = parsed
  } catch {
    // 没有锁文件，或读不出来（视为陈旧锁，直接接管）
  }

  if (holderPid !== null && holderPid !== process.pid && isProcessAlive(holderPid)) {
    throw new SessionOpenError(
      'busy',
      `会话 ${sessionId} 正被进程 ${holderPid} 打开。同一个会话只能有一个写入者 —— ` +
        '请先关掉那个进程，或改用另一个会话。',
    )
  }

  await writeFile(lockPath, String(process.pid), 'utf8')
  return lockPath
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 会话 id
// ---------------------------------------------------------------------------

/** 形如 20260930-142530-4f3a：目录里天然按时间排序，且人眼可读 */
function newSessionId(now: Date = new Date()): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${stamp}-${randomBytes(2).toString('hex')}`
}
