/**
 * 最小结构化日志 —— 可观测层的起点，零依赖。
 *
 * 只用 stdout/stderr，不写文件。原因：这个进程由用户手动启动，
 * 终端就是它的第一现场；等 M1 之后再考虑落盘与轨迹。
 */

export type Level = 'debug' | 'info' | 'warn' | 'error'

const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

let minLevel: number = LEVELS.info

export function setLogLevel(level: Level): void {
  minLevel = LEVELS[level]
}

export function log(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (LEVELS[level] < minLevel) return
  const ts = new Date().toISOString().slice(11, 23)
  const tail = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : ''
  const line = `${ts} ${level.toUpperCase().padEnd(5)} ${msg}${tail}\n`
  if (level === 'warn' || level === 'error') process.stderr.write(line)
  else process.stdout.write(line)
}

export const debug = (msg: string, fields?: Record<string, unknown>): void => log('debug', msg, fields)
export const info = (msg: string, fields?: Record<string, unknown>): void => log('info', msg, fields)
export const warn = (msg: string, fields?: Record<string, unknown>): void => log('warn', msg, fields)
export const error = (msg: string, fields?: Record<string, unknown>): void => log('error', msg, fields)
