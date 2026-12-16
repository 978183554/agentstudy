/**
 * `edit` —— 精确字符串替换。
 *
 * **绝不做"整篇重写"**（SPEC.md 第 7 节第 1 条）。理由很实在：整篇重写意味着
 * 模型要把整个文件重新输出一遍，几百行里漏掉几十行、或者顺手"改进"了它看不惯的写法，
 * 内容就永久没了，而且事后无法分辨"这是模型改的还是本来就那样"。
 *
 * 匹配是**逐字节的字面比较**：不用正则、不做模糊匹配。
 * 差一个空白字符就是不匹配 —— 这看着苛刻，但它是"模型说改哪里就改哪里"的唯一保证。
 *
 * 四种情况必须分开处理，这是本文件最重要的设计：
 *
 *   | 匹配到   | 行为 | 为什么 |
 *   |---|---|---|
 *   | 恰好 1 处 | 改 | 唯一确定，没有歧义 |
 *   | 0 处      | 拒绝，并提示可能是换行符/空白不一致 | 多半是模型记错了文件内容 |
 *   | 多处，上下文不同 | 拒绝，**报出所有匹配的行号** | 让模型就近加长锚点，一次就能改对 |
 *   | 多处，上下文相同 | 拒绝，说清字面替换无法区分 | 硬试也没用，该换办法 |
 *
 * 关于"报行号"这一点：不是报"有多处"就完事。只报个数量，模型手上没有可用的线索，
 * 只能瞎猜；报出行号，它就可以在自己已经读过的内容里定位、看出差异在哪，
 * 然后带上足够上下文一次改对。**含糊的错误信息才是最浪费 token 的那种。**
 */

import { open as openFile, readFile, rename, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { checkPath } from './paths.ts'
import { fail, isReadOnly, ok, requireString, type ToolDefinition, type ToolResult } from './types.ts'

/** Windows 上目标被占用时的重试节奏（实测这三类瞬时错误是 rename 失败的主因） */
const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 120, 160, 200, 200, 200]
/** 瞬时可重试的错误码 */
const TRANSIENT_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])

export const editTool: ToolDefinition = {
  mutates: true,
  audience: ['worker'],

  spec: {
    name: 'edit',
    description: [
      '在文件里做一次精确的字符串替换。',
      '`old_string` 必须在文件里**逐字**出现，而且**只能出现一次**。',
      '差一个空格、一个制表符、一个换行符都会导致不匹配 —— 请从 read_file 的输出里原样复制。',
      '如果 `old_string` 出现多次，工具会拒绝并告诉你它们在第几行；这时把 `old_string` 加长到包含足够的上下文，让它只匹配你要改的那一处。',
      '改文件之前请先 read_file 读过它。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '要修改的文件。相对路径按会话工作目录解析。' },
        old_string: { type: 'string', description: '要被替换掉的原文，必须逐字匹配且唯一。' },
        new_string: { type: 'string', description: '替换成什么。传空字符串表示删除这段。' },
      },
      required: ['file_path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    // ---- 参数校验（失败信息要具体，别只说"参数不对"）----
    const pathArg = requireString(args, 'file_path')
    if (!pathArg.ok) return fail('ARGS_INVALID', pathArg.message)

    const oldArg = requireString(args, 'old_string')
    if (!oldArg.ok) return fail('ARGS_INVALID', `\`old_string\` ${oldArg.message.replace(/^`old_string` /, '')}`)

    const newRaw = args['new_string']
    if (typeof newRaw !== 'string') {
      return fail('ARGS_INVALID', '`new_string` 必须是字符串（要删除内容就传空字符串 ""）。')
    }

    if (oldArg.value === newRaw) {
      return fail(
        'EDIT_NOOP',
        '`old_string` 和 `new_string` 完全相同，这次编辑没有任何效果。如果确实不需要改动，就不要调用这个工具。',
      )
    }

    // ---- 边界 ----
    const checked = checkPath(ctx.workspace, pathArg.value)
    if (!checked.ok) return fail(checked.code as never, checked.text)

    // ---- 权限 ----
    if (isReadOnly(ctx.mode)) {
      return fail(
        'PATH_READ_ONLY',
        [
          `拒绝修改 ${checked.display}：当前会话处于**只读模式**${ctx.mode === null ? '（尚未设置权限模式）' : `（${ctx.mode}）`}。`,
          '只读模式下可以读、但不能改文件。',
          '如果你确实需要修改，请让用户在界面上把会话切换到可写模式。',
        ].join('\n'),
      )
    }

    const target = checked.path

    // ---- 读当前内容 ----
    let buffer: Buffer
    try {
      buffer = await readFile(target)
    } catch (err) {
      if (codeOf(err) === 'ENOENT') {
        return fail(
          'FILE_NOT_FOUND',
          `文件不存在：${checked.display}\nedit 只能修改已存在的文件；要新建文件请用别的办法（S4 暂不提供 write_file）。`,
        )
      }
      return fail('READ_FAILED', `读取 ${checked.display} 失败：${messageOf(err)}`)
    }

    const content = buffer.toString('utf8')

    // ---- 定位所有匹配 ----
    // 先按原样找。找不到再试"把 LF 统一成 CRLF"——这是真实且常见的一类失败：
    // 文件是 Windows 换行，而模型给的是 Unix 换行。
    let needle = oldArg.value
    let offsets = findAllOffsets(content, needle)
    let newlineAdjusted = false

    if (offsets.length === 0 && content.includes('\r\n')) {
      const crlfNeedle = needle.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
      const crlfOffsets = findAllOffsets(content, crlfNeedle)
      if (crlfOffsets.length > 0) {
        needle = crlfNeedle
        offsets = crlfOffsets
        newlineAdjusted = true
      }
    }

    // ---- 0 处 ----
    if (offsets.length === 0) {
      const hints = [
        `在 ${checked.display} 里找不到这段原文。`,
        '注意：匹配是逐字节的，差一个空格或制表符都会失败。',
        '建议先 read_file 看一眼确切内容，再从输出里原样复制 `old_string`。',
      ]
      if (content.includes('\r\n')) {
        hints.push('另外：这个文件用的是 Windows 换行（CRLF），如果原文跨多行，请注意换行符。')
      }
      return fail('EDIT_NOT_FOUND', hints.join('\n'))
    }

    // ---- 多处 ----
    if (offsets.length > 1) {
      const lines = offsets.map((offset) => lineNumberAt(content, offset))
      const lineList = lines.join(', ')
      return fail(
        'AMBIGUOUS_EDIT',
        [
          `没有做任何修改：这段原文在 ${checked.display} 里出现了 ${offsets.length} 次，位置在第 ${lineList} 行。`,
          '请把 `old_string` 加长，多包含它前面或后面的几行，让它只匹配你要改的那一处。',
          '注意只能改一处 —— 这个工具没有"全部替换"选项。',
        ].join('\n'),
      )
    }

    // ---- 恰好 1 处：动手 ----
    const at = offsets[0] ?? 0
    const updated = content.slice(0, at) + newRaw + content.slice(at + needle.length)

    const replacedLine = lineNumberAt(content, at)
    const addedLines = countLines(newRaw)
    const removedLines = countLines(needle)

    try {
      await atomicReplace(target, Buffer.from(updated, 'utf8'))
    } catch (err) {
      const code = codeOf(err)
      if (code === 'WRITE_BUSY') {
        return fail(
          'WRITE_BUSY',
          [
            `写 ${checked.display} 失败：文件被别的程序占用，重试了 ${RENAME_RETRY_DELAYS_MS.length} 次仍然不行。`,
            '文件**没有被改动**。请关掉占用它的程序（编辑器、dev server、构建进程）后再试。',
          ].join('\n'),
        )
      }
      return fail(
        'WRITE_FAILED',
        `写 ${checked.display} 失败：${messageOf(err)}\n文件**没有被改动**。`,
      )
    }

    const notes = [
      `已修改 ${checked.display}（第 ${replacedLine} 行）。`,
      describeDelta(removedLines, addedLines),
    ]
    if (newlineAdjusted) {
      notes.push('（原文的换行符与文件不一致，已自动按文件的换行符匹配。）')
    }
    return ok(notes.join(' '))
  },
}

/** 找出全部匹配位置。用 indexOf 逐个推进 —— 不用正则，避免模型给的文本里带正则元字符 */
function findAllOffsets(haystack: string, needle: string): number[] {
  if (needle.length === 0) return []
  const offsets: number[] = []
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) break
    offsets.push(at)
    from = at + needle.length
  }
  return offsets
}

/** 某个字符偏移落在第几行（从 1 开始） */
function lineNumberAt(content: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content[i] === '\n') line += 1
  }
  return line
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let count = 1
  for (const ch of text) if (ch === '\n') count += 1
  return count
}

function describeDelta(removed: number, added: number): string {
  if (removed === added) return `替换了 ${removed} 行。`
  if (added > removed) return `新增了 ${added - removed} 行。`
  return `删除了 ${removed - added} 行。`
}

/**
 * 原子替换：写同目录临时文件 → rename 覆盖。
 *
 * 三条安全性质：
 *   - `'wx'` 独占创建：路径已被占（或被人预置了一个符号链接）就直接失败，不跟随写入
 *   - **同目录**的临时文件：保证和目标在同一个文件系统上，rename 才是原子的
 *   - rename 替换的是**符号链接本身**，不会写穿到它指向的地方
 *
 * 目标文件被占用时（Windows 常见）做有界重试：重试期间**保留同一份临时文件**作 rename 源，
 * 因为内容已经写好且完整，没必要重写。
 */
async function atomicReplace(target: string, bytes: Buffer): Promise<void> {
  const dir = dirname(target)
  const temp = join(dir, `.${basename(target)}.${randomBytes(6).toString('hex')}.tmp`)

  const handle = await openFile(temp, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
  } finally {
    await handle.close()
  }

  let lastError: unknown = null
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await rename(temp, target)
      return
    } catch (err) {
      lastError = err
      const code = codeOf(err)
      if (!TRANSIENT_CODES.has(code) || attempt === RENAME_RETRY_DELAYS_MS.length) break
      await sleep(RENAME_RETRY_DELAYS_MS[attempt] ?? 200)
    }
  }

  // 没换成：把临时文件清掉，别留垃圾。目标文件从头到尾没被碰过
  await unlink(temp).catch(() => undefined)

  if (TRANSIENT_CODES.has(codeOf(lastError))) {
    const busy = new Error('文件被占用') as Error & { code?: string }
    busy.code = 'WRITE_BUSY'
    throw busy
  }
  throw lastError
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function codeOf(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return ''
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
