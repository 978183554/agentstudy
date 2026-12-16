/**
 * 启动配置解析 —— 命令行参数 + 环境变量。
 *
 * 这里**只做解析**，不做 I/O、不读文件。配置文件（~/.agent/config.json）留到 M1。
 */

import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

export interface Config {
  /** 0 表示自动挑一个空闲端口 */
  readonly port: number
  readonly host: string
  /** 一次性访问令牌，浏览器首次访问校验后种 cookie */
  readonly token: string
  readonly openBrowser: boolean
  /** 工作区根目录（M1 起的路径边界基准） */
  readonly workspace: string
  /** 会话数据目录（默认 ~/.agent） */
  readonly home: string
  readonly hasApiKey: boolean
  readonly model: string
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error'
}

export const DEFAULT_MODEL = 'deepseek-flash'

const USAGE = `
用法: npm start [选项]

  --port <n>          监听端口（默认 0 = 自动选择空闲端口）
  --host <addr>       监听地址（默认 127.0.0.1，不要改成 0.0.0.0）
  --workspace <path>  工作区根目录（默认当前目录）
  --home <path>       会话数据目录（默认 ~/.agent）
  --model <id>        模型 id（默认 ${DEFAULT_MODEL}）
  --open              启动后自动打开浏览器（默认）
  --no-open           不自动打开浏览器
  --log-level <l>     debug | info | warn | error（默认 info）
  -h, --help          显示本帮助

环境变量:
  DEEPSEEK_API_KEY    DeepSeek API key（S3 起真正使用）
  AGENT_TOKEN         固定访问令牌（方便反复启动时 URL 不变）
  AGENT_PORT          等价于 --port
  AGENT_HOME          等价于 --home
`

export function usage(): string {
  return USAGE.trim()
}

export function parseConfig(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): Config {
  let port = env.AGENT_PORT ? Number.parseInt(env.AGENT_PORT, 10) : 0
  let host = '127.0.0.1'
  let openBrowser = true
  let workspace = process.cwd()
  let home =
    env.AGENT_HOME !== undefined && env.AGENT_HOME.length > 0
      ? resolve(env.AGENT_HOME)
      : resolve(homedir(), '.agent')
  let model = DEFAULT_MODEL
  let logLevel: Config['logLevel'] = 'info'

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue

    // 支持 --key value 与 --key=value 两种写法
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg : arg.slice(0, eq)
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1)

    const take = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) return undefined
      i += 1
      return next
    }

    switch (key) {
      case '--port': {
        const v = take()
        const n = v === undefined ? Number.NaN : Number.parseInt(v, 10)
        if (!Number.isInteger(n) || n < 0 || n > 65535) {
          throw new Error(`--port 需要一个 0~65535 的整数，收到: ${v ?? '(空)'}`)
        }
        port = n
        break
      }
      case '--host':
        host = take() ?? host
        break
      case '--workspace': {
        const v = take()
        if (v === undefined) throw new Error('--workspace 需要一个路径')
        workspace = resolve(v)
        break
      }
      case '--home': {
        const v = take()
        if (v === undefined) throw new Error('--home 需要一个路径')
        home = resolve(v)
        break
      }
      case '--model':
        model = take() ?? model
        break
      case '--log-level': {
        const v = take()
        if (v !== 'debug' && v !== 'info' && v !== 'warn' && v !== 'error') {
          throw new Error(`--log-level 只能是 debug|info|warn|error，收到: ${v ?? '(空)'}`)
        }
        logLevel = v
        break
      }
      case '--open':
        openBrowser = true
        break
      case '--no-open':
        openBrowser = false
        break
      case '-h':
      case '--help':
        throw new UsageRequested()
      default:
        throw new Error(`未知参数: ${arg}`)
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`端口不合法: ${String(port)}`)
  }

  const token = env.AGENT_TOKEN ?? randomBytes(24).toString('base64url')

  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    // 见 AGENTS.md 第八节：这是个拥有文件系统权限的 agent，绝不能对外暴露
    throw new Error(`拒绝绑定 ${host}：只允许 127.0.0.1 / localhost / ::1`)
  }

  return {
    port,
    host,
    token,
    openBrowser,
    workspace,
    home,
    hasApiKey: typeof env.DEEPSEEK_API_KEY === 'string' && env.DEEPSEEK_API_KEY.length > 0,
    model,
    logLevel,
  }
}

/** 用异常表达「用户要看帮助」，避免和真正的错误混在一起 */
export class UsageRequested extends Error {
  constructor() {
    super('usage requested')
    this.name = 'UsageRequested'
  }
}
