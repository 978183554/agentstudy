/**
 * 存储层：这张机器上的设置 —— 目前只有 API key 和「新建会话时的默认模型」。
 *
 * 为什么和会话事件日志分开放：设置是**这台机器的**，不是**某个会话的**。
 * 塞进事件日志会污染「模型能看到什么」那条白名单，也会让每个会话都背着一份全局配置。
 *
 * 两条规矩：
 *
 * 1. **明文 key 绝不出现在任何响应里。** 读设置只回「配没配」「脱敏后长什么样」「从哪来的」，
 *    要改就整条覆盖写入。这样即使浏览器被别的东西读了，也拿不到 key。
 * 2. **写文件时先设权限再写内容**，不留一个「权限还没收窄但内容已经写上」的窗口。
 *    在 Windows 上 chmod 基本是空操作（ACL 才作数），那里靠的是用户目录本身已经只有你能进。
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface Settings {
  /** DeepSeek API key。null 表示没配过。 */
  readonly apiKey: string | null
  /** 新建会话时的默认模型。null 表示用启动参数给的那个。 */
  readonly model: string | null
}

export const DEFAULT_SETTINGS: Settings = { apiKey: null, model: null }

/** 设置存哪里：<home>/settings.json */
export function settingsPath(home: string): string {
  return join(home, 'settings.json')
}

export async function loadSettings(home: string): Promise<Settings> {
  let raw: string
  try {
    raw = await readFile(settingsPath(home), 'utf8')
  } catch {
    // 没有这个文件是正常状态：一切都还是默认值
    return DEFAULT_SETTINGS
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      apiKey: typeof parsed['apiKey'] === 'string' && parsed['apiKey'].length > 0 ? parsed['apiKey'] : null,
      model: typeof parsed['model'] === 'string' && parsed['model'].length > 0 ? parsed['model'] : null,
    }
  } catch {
    // 文件坏了：不静默当成空设置（那会让用户以为自己没配过 key），直接说清楚
    throw new Error(`${settingsPath(home)} 不是合法的 JSON，拒绝加载。修好它或删掉它再启动。`)
  }
}

export async function saveSettings(home: string, settings: Settings): Promise<void> {
  const path = settingsPath(home)
  await mkdir(home, { recursive: true })

  const body = `${JSON.stringify({ apiKey: settings.apiKey, model: settings.model }, null, 2)}\n`
  // 先写临时文件再改名：改到一半被打断，也不会留下半个坏的设置文件
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`

  try {
    // 权限在**创建**的时候就收窄，而不是写完之后再收
    await writeFile(temp, body, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, path)
  } catch (err) {
    await unlink(temp).catch(() => undefined)
    throw err
  }
}

/**
 * 脱敏后的样子，给人看的。
 *
 * 刻意不返回原文，也不返回能反推出原文的东西：只留头尾几个字符当「是不是这一把」的线索。
 */
export function maskApiKey(key: string): string {
  if (key.length <= 10) return '•'.repeat(Math.max(key.length, 4))
  return `${key.slice(0, 6)}${'•'.repeat(8)}${key.slice(-4)}`
}

/** key 最终从哪来。界面上要能说清楚「你配的」和「环境变量给的」不是一回事。 */
export type ApiKeySource = 'settings' | 'env' | 'none'

export function pickApiKey(
  settings: Settings,
  env: Record<string, string | undefined>,
): { key: string | null; source: ApiKeySource } {
  if (settings.apiKey !== null) return { key: settings.apiKey, source: 'settings' }
  const fromEnv = env['DEEPSEEK_API_KEY']
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return { key: fromEnv, source: 'env' }
  return { key: null, source: 'none' }
}
