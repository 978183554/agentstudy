/**
 * 唯一的 composition root。
 *
 * 职责：把配置解析成 Config，把各层的实现组装起来，准备会话，起 HTTP 服务，
 * 打印地址，开浏览器。这里是**整个仓库唯一允许同时 import 各层具体实现的地方**
 * （见 AGENTS.md 硬约束 2）。
 *
 * S2 起，记忆层（session）是真实存在的：启动时恢复最近一个会话，没有就新建一个。
 */

import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { parseConfig, usage, UsageRequested, type Config } from './config.ts'
import { error, info, setLogLevel, warn } from './log/log.ts'
import { openStore, type SessionStore } from './session/store.ts'
import {
  loadSettings,
  pickApiKey,
  saveSettings,
  type ApiKeySource,
  type Settings,
} from './storage/settings.ts'
import { createServer } from './surface/server.ts'

const VERSION = '0.4.0'

async function main(): Promise<void> {
  let cfg: Config
  try {
    cfg = parseConfig(process.argv.slice(2), process.env)
  } catch (err) {
    if (err instanceof UsageRequested) {
      process.stdout.write(`${usage()}\n`)
      return
    }
    process.stderr.write(`启动参数错误: ${err instanceof Error ? err.message : String(err)}\n\n`)
    process.stderr.write(`${usage()}\n`)
    process.exitCode = 2
    return
  }

  setLogLevel(cfg.logLevel)

  const store = await openStore(cfg.home)

  // 设置读一次进内存，之后由 saveSettings 负责刷新。deps 里的函数会被每个请求调用，
  // 不能每次请求都去读盘。
  let settings = await loadSettings(cfg.home)

  const defaultModel = (): string => settings.model ?? cfg.model
  const resolveApiKey = (): { key: string | null; source: ApiKeySource } =>
    pickApiKey(settings, process.env)

  const loadSettingsDep = (): Promise<Settings> => Promise.resolve(settings)
  const saveSettingsDep = async (next: Settings): Promise<void> => {
    await saveSettings(cfg.home, next)
    settings = next
  }

  const session = await prepareSession(store, cfg, defaultModel())

  const here = dirname(fileURLToPath(import.meta.url))
  const distDir = join(here, '..', 'dist', 'web')
  const hasBuild = await exists(join(distDir, 'index.html'))

  const app = createServer({
    token: cfg.token,
    workspace: cfg.workspace,
    distDir,
    version: VERSION,
    store,
    defaultSessionId: session.sessionId,
    loadSettings: loadSettingsDep,
    saveSettings: saveSettingsDep,
    resolveApiKey,
    defaultModel,
    envKeyPresent: () =>
      typeof process.env['DEEPSEEK_API_KEY'] === 'string' &&
      (process.env['DEEPSEEK_API_KEY'] ?? '').length > 0,
  })

  const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, (address) => {
    const url = `http://127.0.0.1:${address.port}/?t=${cfg.token}`
    printBanner({
      url,
      cfg,
      hasBuild,
      sessionId: session.sessionId,
      resumed: session.resumed,
      messageCount: session.messageCount,
      model: defaultModel(),
      apiKey: resolveApiKey(),
    })

    if (cfg.openBrowser) {
      openBrowser(url)
    } else {
      info('已跳过自动打开浏览器（--no-open）')
    }
  })

  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    info(`收到 ${signal}，正在等待事件落盘…`)

    void (async () => {
      // 事件是同步落盘的，所以这里只需要释放锁、关闭句柄。
      await store.closeAll().catch(() => undefined)
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 1500).unref()
    })()
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

interface PreparedSession {
  readonly sessionId: string
  readonly resumed: boolean
  readonly messageCount: number
}

/**
 * 启动时恢复最近一个会话；没有就新建。
 *
 * 「关掉服务明天再开，内容还在」这条验收，靠的就是这里。
 */
async function prepareSession(
  store: SessionStore,
  cfg: Config,
  model: string,
): Promise<PreparedSession> {
  const recent = await store.mostRecent()

  if (recent !== null) {
    try {
      const log = await store.open(recent)
      return {
        sessionId: log.sessionId,
        resumed: true,
        messageCount: log.state.messages.length,
      }
    } catch (err) {
      // 例如另一个进程正占着这个会话。不静默吞掉，也不让整个服务起不来。
      warn('无法恢复最近的会话，改为新建一个', { sessionId: recent, reason: String(err) })
    }
  }

  const log = await store.create('新会话', cfg.workspace, model)
  return { sessionId: log.sessionId, resumed: false, messageCount: 0 }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

interface BannerInput {
  readonly url: string
  readonly cfg: Config
  readonly hasBuild: boolean
  readonly sessionId: string
  readonly resumed: boolean
  readonly messageCount: number
  readonly model: string
  readonly apiKey: { key: string | null; source: ApiKeySource }
}

const API_KEY_SOURCE_TEXT: Record<ApiKeySource, string> = {
  settings: '已配置（界面上设的）',
  env: '已配置（来自环境变量 DEEPSEEK_API_KEY）',
  none: '未配置 —— 启动后在界面左侧「设置」里填',
}

function printBanner(input: BannerInput): void {
  const { url, cfg, hasBuild, sessionId, resumed, messageCount, model, apiKey } = input
  const pad = (label: string): string => label.padEnd(9, ' ')
  const frontend = hasBuild ? 'React 前端（dist/web）' : '内置页面（dist/web 未构建）'

  const lines = [
    '',
    `  Agent  v${VERSION}`,
    '',
    `  ${pad('地址')}${url}`,
    `  ${pad('会话')}${sessionId}${resumed ? `  （已恢复，${messageCount} 条）` : '  （新建）'}`,
    `  ${pad('数据目录')}${cfg.home}`,
    `  ${pad('工作区')}${cfg.workspace}`,
    `  ${pad('模型')}${model}`,
    `  ${pad('API key')}${API_KEY_SOURCE_TEXT[apiKey.source]}`,
    `  ${pad('前端')}${frontend}`,
    '',
  ]

  if (!hasBuild) {
    lines.push('  内置页面已经能打字、能看到事件流、刷新不丢。')
    lines.push('  跑一次 npm run build 就能看到 React 前端。')
    lines.push('')
  }

  lines.push('  Ctrl-C 停止')
  lines.push('')

  process.stdout.write(`${lines.join('\n')}\n`)
}

/**
 * 打开系统默认浏览器。失败不影响启动——地址已经打印出来了。
 */
function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      // windowsVerbatimArguments + 显式空标题：`start` 会把第一个引号参数当作窗口标题
      spawn('cmd', ['/c', `start "" "${url}"`], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true,
      }).unref()
      return
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
    spawn(opener, [url], { detached: true, stdio: 'ignore' }).unref()
  } catch (err) {
    warn('自动打开浏览器失败，请手动访问上面的地址', { message: String(err) })
  }
}

main().catch((err: unknown) => {
  error('启动失败', { message: err instanceof Error ? err.message : String(err) })
  if (err instanceof Error && err.stack) process.stderr.write(`${err.stack}\n`)
  process.exit(1)
})
