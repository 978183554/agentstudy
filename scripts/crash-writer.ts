/**
 * 验收第 2 条（崩溃安全）用的"陪练进程"。
 *
 * 它不停地往一个会话里追加体量较大的事件，父进程会在一小会儿之后把它**强杀**，
 * 用来制造真实的「文件尾部有半行」场景 —— 这是模拟不出来的，
 * 必须真的让一个进程在写盘中间死掉。
 *
 * 用法: node scripts/crash-writer.ts <home> <sessionId>
 */

import { openStore } from '../src/session/store.ts'

const [home, sessionId] = process.argv.slice(2)

if (home === undefined || sessionId === undefined) {
  process.stderr.write('用法: node scripts/crash-writer.ts <home> <sessionId>\n')
  process.exit(2)
}

const store = await openStore(home)
const log = await store.open(sessionId)

let tick = 0

// 每行 ~2KB：让单次 write 足够大，被强杀时才有机会撕裂
const filler = 'x'.repeat(1024)

setInterval(() => {
  tick += 1
  log.append('assistant/frame', {
    blocks: [
      { kind: 'text', text: `crash-writer tick ${tick}` },
      { kind: 'thinking', text: filler },
    ],
  })
}, 1)

// 活着别退出，等父进程来杀
process.stdout.write(`crash-writer 已启动 session=${sessionId}\n`)
