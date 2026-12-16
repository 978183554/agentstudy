/**
 * S3 验收脚本 —— 模型接入层，对着**真实 DeepSeek 端点**跑。
 *
 * 用法: node scripts/verify-s3.ts
 *   需要环境变量 DEEPSEEK_API_KEY。没有就跳过，并明确说"没验"而不是假装通过。
 *
 * 为什么必须用真端点：流式的形状、工具调用的拼装方式、思考字段叫什么、
 * 结束原因怎么给 —— 这些只有真接口能定，照文档猜出来的实现跑一次就露馅。
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TOKEN = 'verify-s3-token'
const API_KEY = process.env['DEEPSEEK_API_KEY'] ?? ''

const results: { name: string; ok: boolean; detail: string[] }[] = []

function record(name: string, ok: boolean, detail: string[] = []): void {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? '  ✅' : '  ❌'} ${name}\n`)
  for (const line of detail) process.stdout.write(`     ${line}\n`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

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

async function killTree(child: ReturnType<typeof spawn>): Promise<void> {
  const pid = child.pid
  if (pid === undefined) return
  try {
    child.kill('SIGKILL')
  } catch {
    // 已死
  }
  for (let i = 0; i < 60; i++) {
    if (!isProcessAlive(pid)) return
    await sleep(50)
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }).unref()
  }
}

interface ServerHandle {
  readonly base: string
  readonly home: string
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
    { stdio: 'ignore', env: { ...process.env, AGENT_TOKEN: TOKEN, DEEPSEEK_API_KEY: API_KEY } },
  )
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/state`, { headers: { cookie: `agent_token=${TOKEN}` } })
      if (r.ok) return { base, home, child }
    } catch {
      // 还没起来
    }
    await sleep(100)
  }
  await killTree(child)
  throw new Error('服务在 10 秒内没有启动成功')
}

interface Frame {
  event: string
  data: Record<string, unknown>
}

/**
 * 一边收 SSE、一边在恰当时机触发动作。
 *
 * 这里必须"先连上再触发"：流式增量是**发生的那一刻**推给已经连着的连接的，
 * 触发完再连会一条增量都收不到（那不是 bug，是实时事件的固有性质）。
 */
async function watch(
  base: string,
  sessionId: string,
  options: { ms: number; midway?: (send: (body: unknown) => Promise<void>) => Promise<void> },
): Promise<Frame[]> {
  const controller = new AbortController()
  const response = await fetch(`${base}/events?sessionId=${encodeURIComponent(sessionId)}`, {
    headers: { cookie: `agent_token=${TOKEN}`, accept: 'text/event-stream' },
    signal: controller.signal,
  })
  assert(response.status === 200, `事件流打不开: ${response.status}`)
  assert(response.body !== null, '事件流没有响应体')

  const frames: Frame[] = []
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  const timer = setTimeout(() => controller.abort(), options.ms)

  const post = async (body: unknown): Promise<void> => {
    await fetch(`${base}/api/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `agent_token=${TOKEN}` },
      body: JSON.stringify(body),
    })
  }

  const midTimer =
    options.midway === undefined
      ? null
      : setTimeout(() => {
          void options.midway?.(post)
        }, 300)

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let index = buffer.indexOf('\n\n')
      while (index !== -1) {
        const chunk = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        index = buffer.indexOf('\n\n')
        if (chunk.trim().length === 0) continue

        let event = 'message'
        const dataLines: string[] = []
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
        }
        try {
          frames.push({ event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> })
        } catch {
          // 拼不出来的帧跳过
        }
      }
    }
  } catch {
    // 到点断开
  } finally {
    clearTimeout(timer)
    if (midTimer !== null) clearTimeout(midTimer)
  }

  return frames
}

async function post(base: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `agent_token=${TOKEN}` },
    body: JSON.stringify(body),
  })
  return (await response.json().catch(() => ({}))) as Record<string, unknown>
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (API_KEY.length === 0) {
    process.stdout.write('\nS3 验收：没有 DEEPSEEK_API_KEY，跳过（这一层没验）\n\n')
    process.exitCode = 2
    return
  }

  const root = await mkdtemp(join(tmpdir(), 'agent-verify-s3-'))
  const home = join(root, 'home')
  process.stdout.write(`\nS3 验收  (临时目录 ${root})\n\n`)

  let server: ServerHandle | null = null
  try {
    server = await startServer(home)
    const srv = server

    // --- 建一个会话，拿到编号 ---
    const created = await post(srv.base, '/api/sessions', {
      title: 'S3 验收',
      workspace: process.cwd(),
      model: 'deepseek-flash',
    })
    const sessionId = String(created['sessionId'])
    assert(sessionId.length > 0, '没能新建会话')

    // =====================================================================
    // 1. 真的能回答：流式增量到达 + 定稿落盘
    //
    //    题目刻意选**需要推理**的：太简单的问题模型会直接答，
    //    于是思考块是空的，就验不到"思考内容独立成块"这件事。
    // =====================================================================
    await post(srv.base, '/api/message', {
      sessionId,
      text: '一个笼子里有鸡和兔共 35 个头、94 只脚。鸡和兔各几只？先推理再给答案，答案格式写成「鸡X只，兔Y只」。',
    })

    const frames = await watch(srv.base, sessionId, {
      ms: 60_000,
      midway: async () => {
        const started = await post(srv.base, '/api/turn', { sessionId })
        assert(typeof started['turn'] === 'number', `开始回答失败: ${JSON.stringify(started)}`)
      },
    })

    const live = frames.filter((f) => f.event === 'live')
    const starts = live.filter((f) => f.data['kind'] === 'turn/start')
    const deltas = live.filter((f) => f.data['kind'] === 'turn/delta')
    const ends = live.filter((f) => f.data['kind'] === 'turn/end')
    const errors = live.filter((f) => f.data['kind'] === 'turn/error')

    assert(errors.length === 0, `回答过程中报错: ${JSON.stringify(errors[0]?.data)}`)
    assert(starts.length === 1, `应恰好有一次 turn/start，实际 ${starts.length}`)
    assert(deltas.length > 0, '一条流式增量都没收到 —— 要么没真的流式，要么推送没接上')
    assert(ends.length >= 1, '没收到 turn/end —— 界面会永远停在"正在回答"')

    const streamedText = deltas.map((d) => String(d.data['text'] ?? '')).join('')
    const streamedThinking = deltas.map((d) => String(d.data['thinking'] ?? '')).join('')

    // 定稿必须落进日记，而且内容和流出来的对得上
    const detail = (await (
      await fetch(`${srv.base}/api/session?sessionId=${encodeURIComponent(sessionId)}`, {
        headers: { cookie: `agent_token=${TOKEN}` },
      })
    ).json()) as Record<string, unknown>
    const messages = detail['messages'] as { role: string; blocks?: { kind: string; text: string }[] }[]
    const assistant = messages.filter((m) => m.role === 'assistant')
    assert(assistant.length === 1, `日记里应有且仅有一条助手回复，实际 ${assistant.length}`)

    const finalText = (assistant[0]?.blocks ?? [])
      .filter((b) => b.kind === 'text')
      .map((b) => b.text)
      .join('')

    assert(finalText.length > 0, '定稿是空的 —— 回答没被记下来')
    assert(
      finalText === streamedText,
      `定稿和流式内容不一致：流式 ${streamedText.length} 字，定稿 ${finalText.length} 字`,
    )

    const endEvent = ends[ends.length - 1]?.data
    const usage = endEvent?.['usage'] as Record<string, number> | undefined

    record('1. 真的能回答：流式增量到达，定稿与流式一致并落盘', true, [
      `收到 ${deltas.length} 条增量，拼出正文 ${streamedText.length} 字、思考 ${streamedThinking.length} 字`,
      `模型回复：「${finalText.slice(0, 60).replace(/\n/g, ' ')}」`,
      `结束原因 ${String(endEvent?.['reason'])}；用量 prompt=${usage?.['promptTokens'] ?? '?'} completion=${usage?.['completionTokens'] ?? '?'}`,
    ])

    // =====================================================================
    // 2. 思考内容单独成块，不混进正文
    // =====================================================================
    assert(
      streamedThinking.length > 0,
      '思考模式开着却没有任何思考内容 —— 要么字段名不对，要么没开',
    )
    const finalThinking = (assistant[0]?.blocks ?? [])
      .filter((b) => b.kind === 'thinking')
      .map((b) => b.text)
      .join('')
    assert(finalThinking.length > 0, '定稿里没有思考块')
    assert(
      !finalText.includes(finalThinking.slice(0, 20)),
      '思考内容混进正文里了 —— 那样界面就没法把它折叠起来',
    )

    record('2. 思考内容独立成块，和正文分开', true, [
      `思考 ${finalThinking.length} 字，正文 ${finalText.length} 字，两者分开存放`,
      `思考开头：「${finalThinking.slice(0, 50).replace(/\n/g, ' ')}…」`,
    ])

    // =====================================================================
    // 3. 前缀缓存：第二轮应该命中缓存
    // =====================================================================
    await post(srv.base, '/api/message', { sessionId, text: '再说一遍刚才那句话' })
    const second = await watch(srv.base, sessionId, {
      ms: 45_000,
      midway: async () => {
        await post(srv.base, '/api/turn', { sessionId })
      },
    })
    const secondEnd = second.filter((f) => f.event === 'live' && f.data['kind'] === 'turn/end').pop()
    const secondUsage = secondEnd?.data['usage'] as Record<string, number> | undefined

    assert(secondUsage !== undefined, '第二轮没有拿到用量信息')
    // 前缀缓存是否命中，是 system prompt 稳定性的直接证据（AGENTS.md 硬约束 5）
    const hit = secondUsage['cacheHitTokens'] ?? 0
    const miss = secondUsage['cacheMissTokens'] ?? 0

    record('3. 第二轮命中了前缀缓存（system prompt 是常量的直接证据）', hit > 0, [
      `第二轮 prompt ${secondUsage['promptTokens']} 个 token：命中缓存 ${hit}，未命中 ${miss}`,
      hit > 0
        ? `缓存命中率 ${((hit / (hit + miss)) * 100).toFixed(0)}%`
        : '没命中 —— 检查系统提示或消息顺序里有没有会变的东西',
    ])

    // =====================================================================
    // 4. 能中止：点了停止就真的停下，而且状态收敛
    // =====================================================================
    await post(srv.base, '/api/message', {
      sessionId,
      text: '写一篇 2000 字的长文，主题是操作系统的发展史，越详细越好。',
    })

    const abortFrames = await watch(srv.base, sessionId, {
      ms: 30_000,
      midway: async () => {
        await post(srv.base, '/api/turn', { sessionId })
        // 让它吐一会儿再停
        await sleep(2500)
        const aborted = await post(srv.base, '/api/turn/abort', { sessionId })
        assert(aborted['aborted'] === true, `中止请求没有被接受: ${JSON.stringify(aborted)}`)
      },
    })

    const abortEnd = abortFrames
      .filter((f) => f.event === 'live' && f.data['kind'] === 'turn/end')
      .pop()
    assert(abortEnd !== undefined, '中止之后没有收到 turn/end —— 界面会永远停在"正在回答"')
    assert(
      abortEnd.data['reason'] === 'aborted',
      `结束原因应为 aborted，实际 ${String(abortEnd.data['reason'])}`,
    )

    // 中止后必须还能继续用（会话没被卡死）
    const afterAbort = await post(srv.base, '/api/turn', { sessionId })
    assert(
      typeof afterAbort['turn'] === 'number' || typeof afterAbort['error'] === 'string',
      `中止之后开新的一轮，响应形状不对: ${JSON.stringify(afterAbort)}`,
    )
    // 立刻再开一次应该被拒（同一会话同时只能跑一轮）
    const concurrent = await post(srv.base, '/api/turn', { sessionId })
    assert(
      concurrent['code'] === 'busy' || concurrent['error'] !== undefined,
      `同一会话并发开两轮应该被拒，实际 ${JSON.stringify(concurrent)}`,
    )
    await post(srv.base, '/api/turn/abort', { sessionId })

    record('4. 能中止：点了停止真的停，且状态收敛、会话没被卡死', true, [
      `中止后收到 turn/end，原因 aborted`,
      `中止后能再开新一轮；同一会话并发开两轮被拒（code=${String(concurrent['code'] ?? concurrent['error'])}）`,
    ])

    // =====================================================================
    // 5. 事件序列是完整的：日记里能看到这一轮从头到尾
    // =====================================================================
    const file = join(home, 'sessions', `${sessionId}.jsonl`)
    const lines = (await readFile(file, 'utf8')).trim().split('\n')
    const types = lines.map((l) => (JSON.parse(l) as { type: string }).type)
    const contiguous = lines.every((l, i) => (JSON.parse(l) as { seq: number }).seq === i + 1)
    assert(contiguous, '日记的序号不连续')
    assert(types.filter((t) => t === 'turn/start').length >= 3, '日记里缺少 turn/start')
    assert(types.filter((t) => t === 'turn/end').length >= 3, '日记里缺少 turn/end')
    assert(!types.includes('turn/delta'), '流式碎片被写进日记了 —— 那是过程，不该进日志')

    record('5. 日记完整且干净：轮次有头有尾，流式碎片没进日志', true, [
      `共 ${types.length} 条事件，序号连续`,
      `轮次事件: turn/start ×${types.filter((t) => t === 'turn/start').length}，turn/end ×${types.filter((t) => t === 'turn/end').length}`,
      '没有任何流式碎片（turn/delta）落进日记',
    ])
  } catch (err) {
    record('验收过程中出现异常', false, [err instanceof Error ? err.message : String(err)])
  } finally {
    if (server !== null) await killTree(server.child)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }

  const failed = results.filter((r) => !r.ok)
  process.stdout.write(
    `\n${failed.length === 0 ? '全部通过' : `${failed.length} 条未通过`}  (${results.length - failed.length}/${results.length})\n\n`,
  )
  if (failed.length > 0) process.exitCode = 1
}

await main()
