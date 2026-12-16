/**
 * S2.7 验收脚本 —— 界面用到的三个新能力，逐条在真实服务器上验一遍。
 *
 * 用法: npm run verify:s2.7
 *
 * 验的是：API key 的设置与保密、模型列表、按会话选模型、每个会话记住自己的目录。
 * 其中最关键的一条是**明文 key 绝不出现在任何响应里** —— 这条一旦破了，
 * 任何能读到浏览器流量的东西都能拿到你的 key。
 *
 * 全部跑在临时目录里，不碰你真实的 ~/.agent。
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TOKEN = 'verify-s27-token'
/** 一把足够特别、好在一个大响应里搜出来的假 key */
const FAKE_KEY = 'sk-verify-abcdefghijklmnop-9876543210'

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

interface Reply {
  readonly status: number
  readonly text: string
  readonly json: Record<string, unknown>
}

async function call(url: string, init?: RequestInit): Promise<Reply> {
  const response = await fetch(url, {
    ...init,
    headers: { cookie: `agent_token=${TOKEN}`, ...(init?.headers ?? {}) },
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    // 不是 JSON（例如静态文件）就保持空对象
  }
  return { status: response.status, text, json }
}

const get = (url: string): Promise<Reply> => call(url)
const post = (url: string, body: unknown): Promise<Reply> =>
  call(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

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
    {
      stdio: 'ignore',
      // 刻意不带 DEEPSEEK_API_KEY：这样"key 从哪来"的判断能验得干净
      env: { ...process.env, AGENT_TOKEN: TOKEN, DEEPSEEK_API_KEY: '' },
    },
  )

  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 100; i++) {
    try {
      const reply = await get(`${base}/api/state`)
      if (typeof reply.json['defaultSessionId'] === 'string') {
        return { base, home, child }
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
// 1. API key：能存、能读回脱敏的样子、原文绝不出现在任何响应里
// ---------------------------------------------------------------------------

async function check1ApiKey(server: ServerHandle): Promise<void> {
  const { base } = server

  // 没配之前
  const before = await get(`${base}/api/settings`)
  assert(before.status === 200, `读设置失败: ${before.status}`)
  assert(before.json['hasApiKey'] === false, '一开始不该有 key')
  assert(before.json['apiKeySource'] === 'none', `来源应为 none，实际 ${String(before.json['apiKeySource'])}`)

  // 存一把
  const saved = await post(`${base}/api/settings`, { apiKey: FAKE_KEY })
  assert(saved.status === 200, `存 key 失败: ${saved.text.slice(0, 120)}`)
  assert(saved.json['hasApiKey'] === true, '存完应该说有 key 了')
  assert(saved.json['apiKeySource'] === 'settings', '来源应为 settings')

  const masked = String(saved.json['apiKeyMasked'])
  assert(masked.includes('•'), `脱敏结果应该带掩码，实际 ${masked}`)
  assert(!masked.includes(FAKE_KEY), '脱敏结果里不该有原文')

  // 重新读一次，确认落盘了
  const after = await get(`${base}/api/settings`)
  assert(after.json['hasApiKey'] === true, '重新读应该说有 key')
  assert(
    String(after.json['apiKeyMasked']) === masked,
    `重新读的脱敏结果应一致，实际 ${String(after.json['apiKeyMasked'])}`,
  )

  // 文件里确实存了（这是唯一应该有原文的地方）
  const file = await readFile(join(server.home, 'settings.json'), 'utf8')
  assert(file.includes(FAKE_KEY), 'settings.json 里应该存着原文')

  // 把所有浏览器能上的接口都扫一遍，搜原文
  const surfaces = [
    `${base}/api/state`,
    `${base}/api/settings`,
    `${base}/api/sessions`,
    `${base}/api/models`,
    `${base}/api/session`,
    `${base}/`,
  ]
  const leaks: string[] = []
  for (const url of surfaces) {
    const reply = await get(url)
    if (reply.text.includes(FAKE_KEY)) leaks.push(new URL(url).pathname)
  }
  assert(leaks.length === 0, `这些接口把明文 key 泄出去了: ${leaks.join(', ')}`)

  record('1. API key 能存能读，且明文绝不出现在任何响应里', true, [
    `存的是: ${FAKE_KEY.slice(0, 6)}…（${FAKE_KEY.length} 字符）`,
    `界面看到的: ${masked}`,
    `扫了 ${surfaces.length} 个接口，没有一个把原文吐出来`,
    '原文只存在于 settings.json 里',
  ])

  // 清掉之后应该回到"没有"
  const cleared = await post(`${base}/api/settings`, { apiKey: null })
  assert(cleared.json['hasApiKey'] === false, '清除后应该说没有 key')
}

// ---------------------------------------------------------------------------
// 2. 模型列表：没 key 时给预置的，并说明为什么
// ---------------------------------------------------------------------------

async function check2Models(server: ServerHandle): Promise<void> {
  const { base } = server

  const reply = await get(`${base}/api/models`)
  assert(reply.status === 200, `取模型列表失败: ${reply.status}`)
  assert(reply.json['source'] === 'preset', `没有 key 时应回退预置列表，实际 ${String(reply.json['source'])}`)

  const models = reply.json['models'] as { id: string; name: string }[]
  assert(Array.isArray(models) && models.length > 0, '预置列表不该是空的')
  assert(
    models.some((m) => m.id === 'deepseek-flash'),
    '预置列表里应该有 deepseek-flash',
  )
  assert(typeof reply.json['reason'] === 'string', '应该说明为什么用了预置列表')

  record('2. 模型列表：没有 key 时给预置的几个，并说明原因', true, [
    `来源: ${String(reply.json['source'])}，原因: ${String(reply.json['reason'])}`,
    `预置: ${models.map((m) => m.id).join(', ')}`,
    '有 key 时会去拉官方列表（这条依赖外网，不在这里验）',
  ])
}

// ---------------------------------------------------------------------------
// 3. 每个会话记住自己的目录与模型；换模型会被记进历史
// ---------------------------------------------------------------------------

async function check3Sessions(server: ServerHandle): Promise<void> {
  const { base, home } = server

  const created = await post(`${base}/api/sessions`, {
    title: '甲会话',
    workspace: 'D:\\probe-workspace-a',
    model: 'deepseek-flash',
  })
  assert(created.status === 200, `新建会话失败: ${created.text.slice(0, 140)}`)
  const idA = String(created.json['sessionId'])
  assert(created.json['workspace'] === 'D:\\probe-workspace-a', '工作目录没按传进去的记')

  const other = await post(`${base}/api/sessions`, {
    title: '乙会话',
    workspace: 'D:\\probe-workspace-b',
    model: 'deepseek-v4-pro',
  })
  const idB = String(other.json['sessionId'])

  // A 中途换模型
  const switched = await post(`${base}/api/session/model`, { sessionId: idA, model: 'deepseek-v4-pro' })
  assert(switched.status === 200, `换模型失败: ${switched.text.slice(0, 140)}`)

  // 详情里能看出来
  const detailA = await get(`${base}/api/session?sessionId=${encodeURIComponent(idA)}`)
  assert(detailA.json['model'] === 'deepseek-v4-pro', `A 的模型应为 deepseek-v4-pro，实际 ${String(detailA.json['model'])}`)
  assert(
    detailA.json['workspace'] === 'D:\\probe-workspace-a',
    `A 的目录不该变，实际 ${String(detailA.json['workspace'])}`,
  )

  const detailB = await get(`${base}/api/session?sessionId=${encodeURIComponent(idB)}`)
  assert(detailB.json['model'] === 'deepseek-v4-pro', 'B 的模型与 A 互不影响')

  // 事件真的写进文件了
  const file = join(home, 'sessions', `${idA}.jsonl`)
  const lines = (await readFile(file, 'utf8')).trim().split('\n')
  const events = lines.map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> })
  const types = events.map((e) => e.type)
  assert(
    JSON.stringify(types) === JSON.stringify(['session/meta', 'model/change', 'model/change']),
    `A 的事件序列不对: ${types.join(' -> ')}`,
  )
  assert(events[1]?.data['by'] === 'default', '第一条换模型应标为 default（新建时的选择）')
  assert(events[2]?.data['by'] === 'user', '第二条换模型应标为 user（界面上换的）')

  // 列表里按目录分组
  const list = await get(`${base}/api/sessions`)
  const workspaces = list.json['workspaces'] as { workspace: string; sessions: unknown[] }[]
  assert(Array.isArray(workspaces), 'workspaces 应该是数组')
  const groupA = workspaces.find((w) => w.workspace === 'D:\\probe-workspace-a')
  assert(groupA !== undefined, '列表里应该有一个按 probe-workspace-a 分的组')
  assert(groupA.sessions.length === 1, 'A 目录那组应该只有 1 个会话')

  const summaries = list.json['sessions'] as { sessionId: string; model: string | null; workspace: string }[]
  const summaryA = summaries.find((s) => s.sessionId === idA)
  assert(summaryA?.model === 'deepseek-v4-pro', `列表里 A 的模型应是最新的，实际 ${String(summaryA?.model)}`)

  record('3. 每个会话记住自己的目录与模型，换模型记进历史', true, [
    `A: 目录 ${String(detailA.json['workspace'])}，模型 deepseek-flash → deepseek-v4-pro`,
    `B: 目录 D:\\probe-workspace-b，模型 deepseek-v4-pro（与 A 互不影响）`,
    `A 的事件序列: ${types.join(' -> ')}（换模型两次都留了痕）`,
    `按目录分组得到 ${workspaces.length} 组，A 那组 ${groupA.sessions.length} 个会话`,
  ])
}

// ---------------------------------------------------------------------------
// 4. 界面产物：真的对外提供构建好的前端，而不是内置诊断页
// ---------------------------------------------------------------------------

async function check4Frontend(server: ServerHandle): Promise<void> {
  const { base } = server

  const page = await call(`${base}/?t=${TOKEN}`)
  assert(page.status === 200, `打开首页失败: ${page.status}`)
  assert(!page.text.includes('dist/web 未构建'), '首页仍是内置诊断页 —— 构建产物没被用上')

  const assetMatch = /src="([^"]+\.js)"/.exec(page.text)
  assert(assetMatch !== null, '首页里没找到脚本引用')
  const assetPath = assetMatch[1] ?? ''

  const asset = await get(`${base}${assetPath}`)
  assert(asset.status === 200, `脚本取不到: ${asset.status}`)
  // 新版界面的特征串：设置、模型选择、会话列表都在这个包里
  const hasSettings = asset.text.includes('settings')
  const hasSidebar = asset.text.includes('sidebar')
  assert(hasSettings && hasSidebar, '构建产物看起来不是新版界面')

  record('4. 首页提供的是构建好的前端，且是新版界面', true, [
    `首页大小 ${page.text.length} 字节，引用脚本 ${assetPath}`,
    `脚本 ${(asset.text.length / 1024).toFixed(0)} KB，里面有设置面板与左侧栏的代码`,
  ])
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'agent-verify-s27-'))
  const home = join(root, 'home')

  process.stdout.write(`\nS2.7 验收  (临时目录 ${root})\n\n`)

  let server: ServerHandle | null = null
  try {
    server = await startServer(home)
    await check1ApiKey(server)
    await check2Models(server)
    await check3Sessions(server)
    await check4Frontend(server)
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
