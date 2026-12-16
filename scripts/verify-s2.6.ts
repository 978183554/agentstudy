/**
 * S2.6 验收脚本 —— 四条修复，逐条在真实服务器 / 真实文件上验一遍。
 *
 * 用法: npm run verify:s2.6
 *
 * 和 verify-s2.ts 的区别：那个验的是「记忆层本来对不对」，这个验的是
 * 「S2 上线后发现的四个具体毛病修好了没有」。所以它必须走 HTTP、必须走真文件，
 * 不能只在内存里推演 —— 这四条毛病里有两条的成因恰恰就在「页面和存储怎么用返回值」上。
 *
 * 全部跑在临时目录里，不碰你真实的 ~/.agent。
 */

import { spawn } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openStore } from '../src/session/store.ts'

const TOKEN = 'verify-s26-token'
const results: { name: string; ok: boolean; detail: string[] }[] = []

// ---------------------------------------------------------------------------
// 小工具（与 verify-s2.ts 同一套手法）
// ---------------------------------------------------------------------------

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

/** 句柄优先：Windows 上 child.kill 就是 TerminateProcess，不需要新开进程 */
async function killTree(child: ReturnType<typeof spawn>): Promise<void> {
  const pid = child.pid
  if (pid === undefined) return

  try {
    child.kill('SIGKILL')
  } catch {
    // 已经死了
  }

  for (let i = 0; i < 60; i++) {
    if (!isProcessAlive(pid)) return
    await sleep(50)
  }

  if (process.platform === 'win32') {
    spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }).unref()
  }
}

async function getJson(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(url, { headers: { cookie: `agent_token=${TOKEN}`, ...headers } })
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>
  return { status: response.status, json }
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

  const base = `http://127.0.0.1:${port}`

  for (let i = 0; i < 100; i++) {
    try {
      const state = await getJson(`${base}/api/state`)
      if (typeof state.json['defaultSessionId'] === 'string') {
        return { base, sessionId: state.json['defaultSessionId'] as string, child }
      }
    } catch {
      // 还没起来
    }
    await sleep(100)
  }

  await killTree(child)
  throw new Error('服务在 10 秒内没有启动成功')
}

// ---------------------------------------------------------------------------
// 修复 1：消息的身份 == 它自己的编号（不是它在列表里的位置）
// ---------------------------------------------------------------------------

/**
 * 完全照抄内置页面的渲染逻辑，看「先拉一次已有内容、再让 SSE 补发一遍」
 * 到底画出几条。
 *
 * 修之前：拉回来的是 1、2、3，补发来的是 2、3、4 —— 最后一条画两遍。
 * 修之后：两条路径说的都是同一个编号，一条都不重复。
 */
function simulatePageRender(
  messages: readonly Record<string, unknown>[],
  replayed: readonly { readonly seq: number; readonly text: string }[],
): string[] {
  const rendered = new Set<number>()
  const painted: string[] = []

  const add = (identity: unknown, text: string): void => {
    if (typeof identity !== 'number') return
    if (rendered.has(identity)) return
    rendered.add(identity)
    painted.push(text)
  }

  // 第一步：GET /api/session 拿到的 messages
  for (const m of messages) {
    if (m['role'] === 'user') add(m['eventSeq'], String(m['text']))
  }

  // 第二步：SSE 补发过来的历史（用事件自己的 seq 当身份、带真实文字）
  for (const event of replayed) add(event.seq, event.text)

  return painted
}

async function check1MessageIdentity(server: ServerHandle): Promise<void> {
  const { base, sessionId } = server

  for (const text of ['甲', '乙', '丙']) {
    const posted = await postJson(`${base}/api/message`, { sessionId, text })
    assert(posted.status === 200, `提交消息失败: ${JSON.stringify(posted.json)}`)
  }

  const fetched = await getJson(`${base}/api/session?sessionId=${encodeURIComponent(sessionId)}`)
  assert(fetched.status === 200, `读取会话失败: ${JSON.stringify(fetched.json)}`)

  const messages = (fetched.json['messages'] ?? []) as Record<string, unknown>[]
  const userMessages = messages.filter((m) => m['role'] === 'user')
  assert(userMessages.length === 3, `期望 3 条用户消息，实际 ${userMessages.length}`)

  // 每一条都必须带自己的编号
  const missing = userMessages.filter((m) => typeof m['eventSeq'] !== 'number')
  assert(missing.length === 0, `${missing.length} 条消息缺少 eventSeq —— 页面就只能退回用位置顶替`)

  const identity = userMessages.map((m) => m['eventSeq'] as number)

  // 这里刻意**不写死具体编号**：会话里除了消息还会有别的事件（元信息、换模型……），
  // 编号会随之前后移动。写死就等于"每加一种事件都要来改这行"。
  // 真正要守住的性质是：编号各不相同、都落在会话范围内、且**不等于数组位置**。
  assert(
    new Set(identity).size === identity.length,
    `消息编号出现重复: ${identity.join(',')}`,
  )
  assert(
    identity.every((n) => Number.isInteger(n) && n >= 1 && n <= (fetched.json['lastSeq'] as number)),
    `编号应落在 1..${String(fetched.json['lastSeq'])} 内，实际 ${identity.join(',')}`,
  )
  assert(
    JSON.stringify(identity) !== JSON.stringify([1, 2, 3]),
    '消息编号不该等于列表位置 —— 那正是这个 bug 的根源',
  )

  // 拿真实编号模拟页面两条路径叠加：SSE 会把这三条原样补发一遍
  const replayed = userMessages.map((m) => ({
    seq: m['eventSeq'] as number,
    text: String(m['text']),
  }))
  const painted = simulatePageRender(messages, replayed)
  assert(
    painted.length === 3,
    `期望画出 3 条，实际画出 ${painted.length} 条 —— 有重复：${painted.join(' / ')}`,
  )

  record('1. 消息带自己的编号，页面两条取数路径不再重复', true, [
    `3 条用户消息的编号: ${identity.join(', ')}（会话里还有别的事件，所以不是 1,2,3）`,
    `先拉已有内容、再让 SSE 补发一遍，实画 ${painted.length} 条：${painted.join(' / ')}`,
  ])
}

// ---------------------------------------------------------------------------
// 修复 2：尾部「内容完整、只差换行」的记录必须活下来
// ---------------------------------------------------------------------------

async function check2TailRecord(home: string): Promise<void> {
  const store = await openStore(home)
  const log = await store.create('尾部验证', process.cwd())
  log.append('user/message', { text: '第一条' })
  const sessionId = log.sessionId
  await store.closeAll()

  const file = join(home, 'sessions', `${sessionId}.jsonl`)
  const before = await readFile(file, 'utf8')
  const beforeCount = before.trimEnd().split('\n').length

  // --- 2a：内容完整、只是没有换行 —— 必须保住 ---
  const complete = {
    seq: beforeCount + 1,
    ts: Date.now(),
    type: 'user/message',
    data: { text: '这条内容其实是完整的' },
  }
  await appendFile(file, JSON.stringify(complete), 'utf8')

  const storeA = await openStore(home)
  const reloadedA = await storeA.open(sessionId)
  const textsA = reloadedA.state.messages.map((m) => ('text' in m ? m.text : ''))
  const fileA = await readFile(file, 'utf8')
  await storeA.closeAll()

  assert(
    reloadedA.lastSeq === beforeCount + 1,
    `完整但少换行的那条被吞了：期望 ${beforeCount + 1} 条，实际 ${reloadedA.lastSeq} 条`,
  )
  assert(textsA.includes('这条内容其实是完整的'), '完整记录的内容没能读回来')
  assert(fileA.endsWith('\n'), '保留下来的记录没有被补上换行，下一次追加会写出坏行')

  record('2a. 内容完整、只差换行的尾部记录被保留（以前会被当半行删掉）', true, [
    `事件数 ${beforeCount} → ${reloadedA.lastSeq}，那条记录活了下来`,
    `文件已补上结尾换行，可以继续正常追加`,
  ])

  // --- 2b：真正写坏的半行 —— 必须截掉，且不能污染后续 ---
  await appendFile(file, '{"seq":999,"ts":1,"type":"user/messa', 'utf8')
  const sizeBefore = (await readFile(file, 'utf8')).length

  const storeB = await openStore(home)
  const reloadedB = await storeB.open(sessionId)
  const fileB = await readFile(file, 'utf8')
  assert(fileB.endsWith('\n'), '真正的半行没有被截断')
  assert(!fileB.includes('"seq":999'), '半行内容仍残留在文件里')
  assert(reloadedB.lastSeq === reloadedA.lastSeq, '截断不该改变已有事件数')

  reloadedB.append('user/message', { text: '截断之后追加的一条' })
  await storeB.closeAll()

  const storeC = await openStore(home)
  const reloadedC = await storeC.open(sessionId)
  const contiguous = reloadedC.all().every((e, i) => e.seq === i + 1)
  await storeC.closeAll()
  assert(contiguous, '截断后追加再加载，序号不连续')

  record('2b. 真正写坏的半行仍然被截断，文件可继续追加', true, [
    `截断前 ${sizeBefore} 字节，末尾坏行已清掉`,
    `追加并重新加载后 ${reloadedC.lastSeq} 条，序号连续`,
  ])
}

// ---------------------------------------------------------------------------
// 修复 3：三种「打不开」必须报得不一样
// ---------------------------------------------------------------------------

async function check3OpenFailures(server: ServerHandle, home: string): Promise<void> {
  const { base } = server

  // --- 3a：不存在 ---
  const notFound = await getJson(`${base}/api/session?sessionId=nope-not-here`)
  assert(notFound.status === 404, `不存在的会话应回 404，实际 ${notFound.status}`)
  assert(notFound.json['code'] === 'not-found', `code 应为 not-found，实际 ${String(notFound.json['code'])}`)

  // --- 3b：内容损坏（序号断号）---
  const brokenId = 'broken-seq'
  await writeFile(
    join(home, 'sessions', `${brokenId}.jsonl`),
    '{"seq":1,"ts":1,"type":"session/meta","data":{"sessionId":"broken-seq","title":"坏的","createdAt":1,"workspace":"x"}}\n' +
      '{"seq":3,"ts":1,"type":"user/message","data":{"text":"跳号"}}\n',
    'utf8',
  )

  const corrupt = await getJson(`${base}/api/session?sessionId=${brokenId}`)
  assert(corrupt.status === 500, `内容损坏应回 500，实际 ${corrupt.status}`)
  assert(corrupt.json['code'] === 'corrupt', `code 应为 corrupt，实际 ${String(corrupt.json['code'])}`)
  const corruptMessage = String(corrupt.json['error'])
  assert(corruptMessage.includes('序号不连续'), `损坏原因要能看出是断号，实际: ${corruptMessage}`)

  // --- 3c：被另一个真实进程占着 ---
  // 锁必须真的在别的进程手里，所以请一个陪练进程：它新建会话、打开、然后停在那儿。
  //
  // 编号通过**文件**回传，不用管道读它的输出 —— 受限沙箱里父进程读子进程的管道会 EPERM，
  // 那种环境限制不该让验收脚本假失败。
  const holderScript = join(home, 'holder.mjs')
  const idFile = join(home, 'holder-session-id.txt')
  // 绝对路径在 ESM 里必须写成标准的文件地址形式，Windows 上尤其不能直接写盘符
  const storeUrl = pathToFileURL(join(process.cwd(), 'src', 'session', 'store.ts')).href
  await writeFile(
    holderScript,
    `import { writeFileSync } from 'node:fs'\n` +
      `import { openStore } from ${JSON.stringify(storeUrl)}\n` +
      `const store = await openStore(${JSON.stringify(home)})\n` +
      `const log = await store.create('占用验证', process.cwd())\n` +
      `writeFileSync(${JSON.stringify(idFile)}, log.sessionId, 'utf8')\n` +
      `setInterval(() => {}, 1000)\n`,
    'utf8',
  )

  const holder = spawn(process.execPath, [holderScript], { stdio: 'ignore' })

  try {
    // 等它把会话建好、编号落到文件、锁拿到手
    let victimId = ''
    for (let i = 0; i < 100; i++) {
      await sleep(100)
      const raw = await readFile(idFile, 'utf8').catch(() => '')
      if (raw.trim().length > 0) {
        victimId = raw.trim()
        break
      }
    }
    assert(victimId.length > 0, '陪练进程 10 秒内没有报出会话编号，占用场景未成立')

    const lockPath = join(home, 'sessions', `${victimId}.lock`)
    let lockHeld = false
    for (let i = 0; i < 60; i++) {
      const raw = await readFile(lockPath, 'utf8').catch(() => '')
      if (Number.parseInt(raw.trim(), 10) === holder.pid) {
        lockHeld = true
        break
      }
      await sleep(100)
    }
    assert(lockHeld, `陪练进程 pid=${String(holder.pid)} 没有真的拿到锁，占用场景未成立`)

    const busy = await getJson(`${base}/api/session?sessionId=${victimId}`)
    assert(busy.status === 409, `被占用应回 409，实际 ${busy.status}`)
    assert(busy.json['code'] === 'busy', `code 应为 busy，实际 ${String(busy.json['code'])}`)
    assert(
      String(busy.json['error']).includes('正被进程'),
      `占用原因要能看出是被谁占着，实际: ${String(busy.json['error'])}`,
    )

    // SSE 那条流也要报得一样准，不能退化成「404 会话不存在」
    const busyStream = await fetch(`${base}/events?sessionId=${victimId}`, {
      headers: { cookie: `agent_token=${TOKEN}` },
    })
    assert(busyStream.status === 409, `SSE 打开被占用的会话应回 409，实际 ${busyStream.status}`)

    record('3. 三种「打不开」分别报出不存在 / 被占用 / 内容损坏', true, [
      `不存在 → ${notFound.status} ${String(notFound.json['code'])}`,
      `内容损坏 → ${corrupt.status} ${String(corrupt.json['code'])}｜${corruptMessage.slice(0, 46)}…`,
      `被占用 → ${busy.status} ${String(busy.json['code'])}｜${String(busy.json['error']).slice(0, 46)}…`,
    ])
  } finally {
    await killTree(holder)
  }
}

// ---------------------------------------------------------------------------
// 修复 4：客户端要的历史超出范围，必须明确报错
// ---------------------------------------------------------------------------

async function check4StaleCursor(server: ServerHandle): Promise<void> {
  const { base, sessionId } = server

  // 声称自己已经收到 9999 号 —— 会话根本没那么多
  const stale = await fetch(`${base}/events?sessionId=${encodeURIComponent(sessionId)}`, {
    headers: { cookie: `agent_token=${TOKEN}`, 'last-event-id': '9999' },
  })
  const body = (await stale.json().catch(() => ({}))) as Record<string, unknown>
  assert(stale.status === 400, `越界的 Last-Event-ID 应回 400，实际 ${stale.status}`)
  assert(body['code'] === 'stale-cursor', `code 应为 stale-cursor，实际 ${String(body['code'])}`)
  assert(typeof body['lastSeq'] === 'number', '应当告诉客户端服务端实际到第几号')

  // 合法范围内仍然必须正常补发（别把正常重连一起挡了）
  const ok = await fetch(`${base}/events?sessionId=${encodeURIComponent(sessionId)}`, {
    headers: { cookie: `agent_token=${TOKEN}`, 'last-event-id': '1' },
  })
  assert(ok.status === 200, `范围内的 Last-Event-ID 应正常补发，实际 ${ok.status}`)
  await ok.body?.cancel()

  const fresh = await fetch(`${base}/events?sessionId=${encodeURIComponent(sessionId)}`, {
    headers: { cookie: `agent_token=${TOKEN}` },
  })
  assert(fresh.status === 200, `不带 Last-Event-ID（首次连接）应正常，实际 ${fresh.status}`)
  await fresh.body?.cancel()

  record('4. 越界的补发位置明确报错，正常重连不受影响', true, [
    `声称已收到第 9999 号 → ${stale.status} ${String(body['code'])}，并告知实际最后是第 ${String(body['lastSeq'])} 号`,
    '第 1 号之后补发、以及完全不带位置的全新连接，都照常 200',
  ])
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'agent-verify-s26-'))
  const homeStore = join(root, 'home-store')
  const homeServer = join(root, 'home-server')

  process.stdout.write(`\nS2.6 验收  (临时目录 ${root})\n\n`)

  let server: ServerHandle | null = null

  try {
    await check2TailRecord(homeStore)
    server = await startServer(homeServer)
    await check1MessageIdentity(server)
    await check3OpenFailures(server, homeServer)
    await check4StaleCursor(server)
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
