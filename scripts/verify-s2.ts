/**
 * S2 验收脚本 —— 五条验收逐条真跑，打印实际结果。
 *
 * 用法: npm run verify:s2
 *
 * 全部跑在临时目录里，不碰你真实的 ~/.agent。
 */

import { spawn } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveMessages, fold, MESSAGE_EVENT_TYPES } from '../src/session/projection.ts'
import { openStore } from '../src/session/store.ts'
import {
  KNOWN_EVENT_TYPES,
  type RawEvent,
  type SessionEventType,
} from '../src/session/types.ts'

const TOKEN = 'verify-token'
const results: { name: string; ok: boolean; detail: string[] }[] = []

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function record(name: string, ok: boolean, detail: string[] = []): void {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? '  ✅' : '  ❌'} ${name}\n`)
  for (const line of detail) process.stdout.write(`     ${line}\n`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolvePromise(port))
    })
  })
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 同步轮询等进程消失，超时返回 false。
 *
 * 刻意**不依赖 `child.once('exit')`**：陪练进程是 `unref()` 过的，它的 'exit'
 * 事件不保证还能把事件循环拉起来；而 `waitExit` 里那个 `unref()` 过的超时定时器
 * 也不保持事件循环。两者叠加时，事件循环会在 `await` 期间变空 —— Node 直接以
 * `Detected unsettled top-level await`（exit 13）退出，验收脚本跑到第 2 条就没了。
 *
 * 这里的 `setTimeout` **不 unref**，它本身就是等待期间的 keep-alive，
 * 所以「等进程死掉」这件事立刻变得确定。
 */
function waitDead(pid: number, ms: number): Promise<boolean> {
  if (!isProcessAlive(pid)) return Promise.resolve(true)
  return new Promise<boolean>((resolvePromise) => {
    const deadline = Date.now() + ms
    const tick = (): void => {
      if (!isProcessAlive(pid)) {
        resolvePromise(true)
        return
      }
      if (Date.now() >= deadline) {
        resolvePromise(false)
        return
      }
      setTimeout(tick, 50)
    }
    setTimeout(tick, 50)
  })
}

/**
 * 强杀进程树，并**等到确认死亡**才返回。
 *
 * 顺序很重要：**先用父进程本来就握着的那个句柄**（child.kill 在 Windows 上就是
 * TerminateProcess），taskkill 只用来补刀可能的孙进程。
 *
 * 不能一上来就 taskkill —— 它要新开一个进程、再对目标 OpenProcess，在受限令牌 /
 * 安全软件拦截的环境下会被判 "Access denied"（本机实测）。那样陪练进程会活下来，
 * 而父进程又被它的 handle 一直 ref 住，任务早就跑完了却迟迟退不出去。
 */
async function killTree(child: ReturnType<typeof spawn>): Promise<boolean> {
  const pid = child.pid
  if (pid === undefined) return true

  try {
    // 句柄优先：Windows 上这就是 TerminateProcess，不需要新开进程
    child.kill('SIGKILL')
  } catch {
    // 句柄已失效 == 它已经死了
  }

  // 句柄终止在正常环境下就够了；留一点时间确认，没死才动用 taskkill。
  if (!(await waitDead(pid, 1500))) {
    if (process.platform === 'win32') {
      await new Promise<void>((resolvePromise) => {
        const killer = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' })
        killer.once('exit', () => resolvePromise())
        killer.once('error', () => resolvePromise())
      })
    } else {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // 已经死了
      }
    }
  }

  return await waitDead(pid, 6000)
}

/** finally 里的兜底清理：不等结果，同样句柄优先 */
function killNow(child: ReturnType<typeof spawn>): void {
  const pid = child.pid
  if (pid === undefined) return

  try {
    child.kill('SIGKILL')
  } catch {
    // 已经死了
  }

  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // 已经死了
    }
    return
  }

  const killer = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' })
  killer.on('error', () => undefined)
  killer.unref()
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface SseFrame {
  event: string
  id: string | null
  data: string
}

function parseFrame(chunk: string): SseFrame {
  let event = 'message'
  let id: string | null = null
  const dataLines: string[] = []
  for (const line of chunk.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('id:')) id = line.slice(3).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  return { event, id, data: dataLines.join('\n') }
}

interface CollectOptions {
  readonly ms: number
  readonly lastEventId?: number
  /** 收流过程中执行一次（用来验证「补发完能无缝转实时」） */
  readonly midway?: () => Promise<void>
}

async function collectEvents(
  base: string,
  sessionId: string,
  options: CollectOptions,
): Promise<SseFrame[]> {
  const controller = new AbortController()
  const headers: Record<string, string> = {
    cookie: `agent_token=${TOKEN}`,
    accept: 'text/event-stream',
  }
  if (options.lastEventId !== undefined) headers['last-event-id'] = String(options.lastEventId)

  const response = await fetch(`${base}/events?sessionId=${encodeURIComponent(sessionId)}`, {
    headers,
    signal: controller.signal,
  })
  assert(response.status === 200, `SSE 应返回 200，实际 ${response.status}`)
  assert(response.body !== null, 'SSE 响应没有 body')

  const frames: SseFrame[] = []
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  const timer = setTimeout(() => controller.abort(), options.ms)
  const midTimer =
    options.midway === undefined
      ? null
      : setTimeout(() => {
          void options.midway?.()
        }, Math.floor(options.ms / 3))

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let index = buffer.indexOf('\n\n')
      while (index !== -1) {
        const chunk = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        if (chunk.trim().length > 0) frames.push(parseFrame(chunk))
        index = buffer.indexOf('\n\n')
      }
    }
  } catch {
    // 到点主动断开，正常路径
  } finally {
    clearTimeout(timer)
    if (midTimer !== null) clearTimeout(midTimer)
  }

  return frames
}

function sessionFrames(frames: readonly SseFrame[]): RawEvent[] {
  return frames
    .filter((f) => f.event === 'session')
    .map((f) => JSON.parse(f.data) as RawEvent)
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `agent_token=${TOKEN}` },
    body: JSON.stringify(body),
  })
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>
  return { status: response.status, json }
}

async function getJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers: { cookie: `agent_token=${TOKEN}` } })
  return (await response.json()) as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// 验收 1：记 20 条 → 重新加载 → 状态逐字节相同
// ---------------------------------------------------------------------------

async function check1Consistency(home: string): Promise<void> {
  const store = await openStore(home)
  const log = await store.create('一致性验证', 'D:\\tmp')

  // meta 已由 create 写入，再补 20 条
  for (let i = 1; i <= 10; i++) {
    log.append('user/message', { text: `第 ${i} 个问题` })
    log.append('assistant/frame', { blocks: [{ kind: 'text', text: `第 ${i} 个回答` }] })
  }
  log.append('sandbox/mode', { mode: 'workspace-write' })

  const inMemory = JSON.stringify(log.state)
  const sessionId = log.sessionId
  await store.closeAll()

  // 全新的 store 实例，从磁盘重新读
  const reopened = await openStore(home)
  const reloaded = await reopened.open(sessionId)
  const fromDisk = JSON.stringify(reloaded.state)
  await reopened.closeAll()

  assert(inMemory === fromDisk, '内存状态与磁盘重放结果不一致')
  assert(reloaded.lastSeq === 22, `期望 22 条事件（1 meta + 20 + 1），实际 ${reloaded.lastSeq}`)

  record('1. 一致性：内存状态 == 磁盘重放结果', true, [
    `事件 22 条，消息 ${reloaded.state.messages.length} 条`,
    `状态指纹 ${fromDisk.length} 字节，逐字节相同`,
  ])
}

// ---------------------------------------------------------------------------
// 验收 2：崩溃安全
// ---------------------------------------------------------------------------

async function check2CrashSafety(home: string): Promise<void> {
  // --- 2a：真实强杀 ---------------------------------------------------------
  const store = await openStore(home)
  const log = await store.create('崩溃验证', 'D:\\tmp')
  const sessionId = log.sessionId
  log.append('user/message', { text: '先垫一条' })
  await store.closeAll()

  const file = join(home, 'sessions', `${sessionId}.jsonl`)

  const child = spawn(
    process.execPath,
    [join(process.cwd(), 'scripts', 'crash-writer.ts'), home, sessionId],
    { stdio: 'ignore' },
  )
  child.on('error', (err) => {
    process.stderr.write(`  (诊断) crash-writer 启动失败: ${String(err)}\n`)
  })
  // 子进程默认会 ref 住父进程的事件循环：只要它没死，父进程就一直挂着不退出。
  // 我们要的是「活干完就退」，所以先解除引用，收拾它交给下面的 finally。
  child.unref()

  // 先确认它真的在写，否则这个场景根本没成立
  const sizeBefore = (await stat(file)).size
  let grew = false
  let died = false
  try {
    for (let i = 0; i < 100; i++) {
      await sleep(20)
      if ((await stat(file)).size > sizeBefore) {
        grew = true
        break
      }
    }
    assert(grew, `陪练进程在 2 秒内没有写入任何数据（pid=${String(child.pid)}），崩溃场景未成立`)

    died = await killTree(child)
    assert(died, `陪练进程 pid=${String(child.pid)} 没有被杀死，无法验证崩溃场景`)
  } finally {
    // 上面任何一步炸了（包括强杀失败），都不许留一个活着的写盘进程拖住父进程
    if (!died) killNow(child)
  }
  await sleep(150)

  const rawAfterKill = await readFile(file, 'utf8')
  const endedMidLine = !rawAfterKill.endsWith('\n')

  const reopened = await openStore(home)
  const recovered = await reopened.open(sessionId)
  const seqsContiguous = recovered.all().every((e, i) => e.seq === i + 1)
  assert(seqsContiguous, '强杀后重启，事件序号不连续')
  await reopened.closeAll()

  record('2a. 真实强杀进程后仍能加载', true, [
    `被杀时文件${endedMidLine ? '停在半行（正好命中目标场景）' : '恰好停在完整行（本次没撕裂）'}`,
    `恢复出 ${recovered.lastSeq} 条事件，序号连续`,
  ])

  // --- 2b：构造半行（确定性覆盖） ------------------------------------------
  const before = await readFile(file, 'utf8')
  await appendFile(file, '{"seq":999,"ts":1,"type":"user/messa', 'utf8')

  const store3 = await openStore(home)
  const repaired = await store3.open(sessionId)
  const after = await readFile(file, 'utf8')

  assert(after.endsWith('\n'), '半行没有被截断，文件仍然以不完整内容结尾')
  assert(!after.includes('"seq":999'), '半行内容仍残留在文件里')
  assert(repaired.lastSeq === recovered.lastSeq, '截断后事件数发生了变化')

  // 截断之后必须还能正常追加、正常加载
  repaired.append('user/message', { text: '截断后追加的一条' })
  await store3.closeAll()

  const store4 = await openStore(home)
  const afterAppend = await store4.open(sessionId)
  assert(
    afterAppend.all().every((e, i) => e.seq === i + 1),
    '截断后追加再加载，序号不连续',
  )
  await store4.closeAll()

  record('2b. 尾部半行被截断且文件被修好', true, [
    `截断前 ${Buffer.byteLength(before, 'utf8')} 字节 → 修好后可继续追加`,
    `追加并重新加载后 ${afterAppend.lastSeq} 条，序号连续`,
  ])
}

// ---------------------------------------------------------------------------
// 验收 3 + 4：HTTP 层的不重不漏 / 刷新不丢
// ---------------------------------------------------------------------------

interface ServerHandle {
  readonly base: string
  readonly sessionId: string
  readonly child: ReturnType<typeof spawn>
}

async function startServer(home: string): Promise<ServerHandle> {
  const port = await freePort()
  const child = spawn(
    process.execPath,
    [
      join(process.cwd(), 'src', 'main.ts'),
      '--home',
      home,
      '--port',
      String(port),
      '--no-open',
      '--workspace',
      process.cwd(),
    ],
    { stdio: 'ignore', env: { ...process.env, AGENT_TOKEN: TOKEN } },
  )
  // 同样：别让 server 子进程把父进程的退出拖住
  child.unref()

  const base = `http://127.0.0.1:${port}`

  for (let i = 0; i < 100; i++) {
    try {
      const state = await getJson(`${base}/api/state`)
      if (typeof state['defaultSessionId'] === 'string') {
        return { base, sessionId: state['defaultSessionId'], child }
      }
    } catch {
      // 还没起来
    }
    await sleep(100)
  }

  killNow(child)
  throw new Error('服务在 10 秒内没有启动成功')
}

async function check3And4(server: ServerHandle): Promise<void> {
  const { base, sessionId } = server

  // 写 3 条消息：meta 占 seq 1，所以它们是 2、3、4
  for (const text of ['第一条', '第二条', '第三条']) {
    const response = await postJson(`${base}/api/message`, { sessionId, text })
    assert(response.status === 200, `提交消息失败: ${JSON.stringify(response.json)}`)
  }

  // --- 3：从 seq 2 开始补发，中途再发一条，验证「补发 → 实时」无缝 ---------
  let liveSeq = -1
  const frames = await collectEvents(base, sessionId, {
    ms: 1500,
    lastEventId: 2,
    midway: async () => {
      const response = await postJson(`${base}/api/message`, { sessionId, text: '实时到达的一条' })
      liveSeq = Number(response.json['seq'])
    },
  })

  const events = sessionFrames(frames)
  const seqs = events.map((e) => e.seq)

  assert(seqs.length > 0, '没有收到任何补发事件')
  assert(seqs[0] === 3, `补发起点应为 3，实际 ${String(seqs[0])}`)
  assert(new Set(seqs).size === seqs.length, `补发出现重复: ${seqs.join(',')}`)

  const strictlyIncreasing = seqs.every((s, i) => i === 0 || s > (seqs[i - 1] ?? 0))
  assert(strictlyIncreasing, `序号不是严格递增: ${seqs.join(',')}`)

  const contiguous = seqs.every((s, i) => s === (seqs[0] ?? 0) + i)
  assert(contiguous, `补发有断号: ${seqs.join(',')}`)

  assert(liveSeq > 0, '中途提交的消息没有拿到 seq')
  assert(seqs.includes(liveSeq), `补发完成后，实时到达的 seq ${liveSeq} 没有收到`)

  record('3. 补发不重不漏，且补发后能无缝转实时', true, [
    `请求从 seq 2 补发，实际收到: ${seqs.join(', ')}`,
    `中途提交的消息 seq=${liveSeq} 也在同一条流里到达（说明没有缝隙）`,
  ])

  // --- 4：刷新不丢 --------------------------------------------------------
  const full = sessionFrames(await collectEvents(base, sessionId, { ms: 900 }))
  const fullSeqs = full.map((e) => e.seq)
  assert(
    fullSeqs.every((s, i) => s === i + 1),
    `全新连接应从 seq 1 连续收到全部事件，实际: ${fullSeqs.join(',')}`,
  )

  const state = await getJson(`${base}/api/session?sessionId=${encodeURIComponent(sessionId)}`)
  const messages = (state['messages'] ?? []) as { role: string; text?: string }[]
  const userTexts = messages.filter((m) => m.role === 'user').map((m) => m.text)

  assert(
    JSON.stringify(userTexts) === JSON.stringify(['第一条', '第二条', '第三条', '实时到达的一条']),
    `消息内容或顺序不对: ${JSON.stringify(userTexts)}`,
  )

  // 模拟"刷新"：另开一条全新连接，必须拿到和上面完全一样的东西
  const afterRefresh = sessionFrames(await collectEvents(base, sessionId, { ms: 900 }))
  assert(
    JSON.stringify(afterRefresh.map((e) => e.seq)) === JSON.stringify(fullSeqs),
    '刷新后拿到的事件序列与刷新前不一致',
  )

  record('4. 刷新不丢：新连接从头拿到全部事件，顺序一致', true, [
    `共 ${fullSeqs.length} 条事件，序号 1..${fullSeqs.length} 连续`,
    `用户消息按原顺序还原: ${userTexts.join(' / ')}`,
    '另开一条全新连接重放，结果逐条一致',
  ])
}

// ---------------------------------------------------------------------------
// 验收 5：投影是纯函数
// ---------------------------------------------------------------------------

const SAMPLE_DATA: Record<SessionEventType, unknown> = {
  'session/meta': { sessionId: 'x', title: 't', createdAt: 1, workspace: 'w' },
  'user/message': { text: '样本' },
  'assistant/frame': { blocks: [{ kind: 'text', text: '样本' }] },
  'tool/call': { callId: 'c1', name: 'read_file', args: { path: 'a' } },
  'tool/result': { callId: 'c1', blocks: [{ kind: 'text', text: 'ok' }], isError: false },
  'turn/start': { turn: 1 },
  'turn/end': { turn: 1, reason: 'done' },
  'step/start': { step: 1 },
  'step/end': { step: 1 },
  'sandbox/mode': { mode: 'read-only' },
  'model/change': { model: 'deepseek-flash', by: 'user' },
  'approval/request': { requestId: 'r1', target: 'run_command: ls', args: {} },
  'approval/decision': { requestId: 'r1', decision: 'allow', scope: 'once' },
  compaction: { fromSeq: 1, toSeq: 10, summary: '摘要' },
  'task/create': {
    taskId: 'task-001',
    goal: '示例任务',
    writeSet: ['a.ts'],
    acceptance: null,
    baseCommit: 'abc123',
  },
  'task/dispatch': { taskId: 'task-001', childSessionId: 'child-1', worktree: '/tmp/wt' },
  'task/result': {
    taskId: 'task-001',
    status: 'DONE',
    conclusion: '改好了',
    evidence: [],
    patch: '',
    assumptions: [],
  },
  'task/verdict': { taskId: 'task-001', verdict: 'PASS', checks: [], reasons: [] },
  'task/apply': { taskId: 'task-001', applied: true, detail: '已应用' },
  'task/close': { taskId: 'task-001', status: 'DONE', reason: '完成' },
  'todo/update': { items: [{ text: '示例待办', status: 'pending' }] },
}

function sampleEvent(type: SessionEventType, seq: number): RawEvent {
  return { seq, ts: 1, type, data: SAMPLE_DATA[type] }
}

function check5Purity(): void {
  const base: RawEvent[] = [
    { seq: 1, ts: 1, type: 'session/meta', data: SAMPLE_DATA['session/meta'] },
    { seq: 2, ts: 1, type: 'user/message', data: { text: '你好' } },
    { seq: 3, ts: 1, type: 'assistant/frame', data: { blocks: [{ kind: 'text', text: '你好呀' }] } },
  ]

  // 同一串事件念两遍
  assert(JSON.stringify(fold(base)) === JSON.stringify(fold(base)), 'fold 两次结果不同')

  // 不在白名单里的事件，一条都不许改动发给模型的内容
  const before = JSON.stringify(deriveMessages(base))
  const violations: string[] = []

  for (const type of KNOWN_EVENT_TYPES) {
    if (MESSAGE_EVENT_TYPES.has(type as SessionEventType)) continue
    const withNoise = [...base, sampleEvent(type as SessionEventType, base.length + 1)]
    if (JSON.stringify(deriveMessages(withNoise)) !== before) {
      violations.push(type)
    }
  }

  assert(violations.length === 0, `这些事件不该影响消息序列: ${violations.join(', ')}`)

  // 白名单里的事件，反过来必须能改动
  const withUser = [...base, sampleEvent('user/message', base.length + 1)]
  assert(
    JSON.stringify(deriveMessages(withUser)) !== before,
    '白名单里的 user/message 竟然没有进入消息序列',
  )

  const nonMessageCount = [...KNOWN_EVENT_TYPES].filter(
    (t) => !MESSAGE_EVENT_TYPES.has(t as SessionEventType),
  ).length

  record('5. 投影是纯函数；非白名单事件不影响模型上下文', true, [
    'fold 两次结果逐字节相同',
    `逐个追加了 ${nonMessageCount} 种非白名单事件，deriveMessages() 输出一字未变`,
    '白名单内的 user/message 正常进入消息序列',
  ])
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'agent-verify-s2-'))
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')

  process.stdout.write(`\nS2 验收  (临时目录 ${root})\n\n`)

  let server: ServerHandle | null = null

  try {
    await check1Consistency(homeA)
    await check2CrashSafety(homeA)
    server = await startServer(homeB)
    await check3And4(server)
    check5Purity()
  } catch (err) {
    record('验收过程中出现异常', false, [err instanceof Error ? err.message : String(err)])
  } finally {
    if (server !== null) {
      killNow(server.child)
      await sleep(200)
    }
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }

  const failed = results.filter((r) => !r.ok)
  process.stdout.write(
    `\n${failed.length === 0 ? '全部通过' : `${failed.length} 条未通过`}  (${results.length - failed.length}/${results.length})\n\n`,
  )
  if (failed.length > 0) process.exitCode = 1
}

await main()
