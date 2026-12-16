/**
 * `read_file` —— 带行号、可分页地读文本文件。
 *
 * 为什么这个工具看起来简单却必须认真做：**它是 `edit` 能不能成功的前提。**
 * 模型要改文件，必须先有一份带行号的准确内容；它加长匹配、判断该改哪一处，
 * 全都建立在这份输出上。所以三件事不能将就：
 *
 * 1. **行号必须准**，且从 1 开始 —— 模型后面报的就是这些号。
 * 2. **绝不静默省略。** 无论是因为分页还是因为太长，都要说清"还有多少、怎么拿"。
 *    （见截断机制：静默截断比不截断更危险。）
 * 3. **保留制表符，不转成空格。** 模型会直接从输出里复制文本当 `edit` 的原文，
 *    你把 tab 变成空格，它复制过去就匹配不上了 —— 一整类失败由此消失。
 */

import { isUtf8 } from 'node:buffer'
import { readFile, stat } from 'node:fs/promises'
import { checkPath } from './paths.ts'
import { byteLength } from './truncate.ts'
import { fail, ok, optionalInt, requireString, type ToolDefinition, type ToolResult } from './types.ts'

/** 不传 limit 时默认读多少行。够看清一个函数，又不至于一次吞掉整个文件 */
const DEFAULT_LIMIT = 200
/** 上限。再大就该分页了 */
const MAX_LIMIT = 2000
/** 单行太长（压缩过的 JS、生成的 JSON）就截断它，否则一行能吃掉整个预算 */
const MAX_CHARS_PER_LINE = 2000
/** 整个结果的字数预算 */
const MAX_OUTPUT_BYTES = 80_000
/** 判定"这是不是文本"时看开头多少字节 */
const SNIFF_BYTES = 8192

export const readFileTool: ToolDefinition = {
  mutates: false,

  spec: {
    name: 'read_file',
    description: [
      '读取一个文本文件，返回带行号的内容。',
      '改文件之前必须先读它 —— 你需要看到确切内容才能给出精确的替换原文。',
      '默认只读开头一部分；用 offset / limit 分页读后面。',
      '输出里的行号从 1 开始，可以直接用在后续的编辑里。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '要读的文件路径。相对路径按会话工作目录解析。' },
        offset: { type: 'integer', description: '从第几行开始读（从 1 开始）。省略则从开头读。' },
        limit: { type: 'integer', description: `最多读多少行。默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}。` },
      },
      required: ['file_path'],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const pathArg = requireString(args, 'file_path')
    if (!pathArg.ok) return fail('ARGS_INVALID', pathArg.message)

    const offsetArg = optionalInt(args, 'offset', { min: 1, max: Number.MAX_SAFE_INTEGER })
    if (!offsetArg.ok) return fail('ARGS_INVALID', offsetArg.message)

    const limitArg = optionalInt(args, 'limit', { min: 1, max: MAX_LIMIT })
    if (!limitArg.ok) return fail('ARGS_INVALID', limitArg.message)

    const checked = checkPath(ctx.workspace, pathArg.value)
    if (!checked.ok) return fail(checked.code as never, checked.text)

    const target = checked.path

    // --- 先看它存在不存在、是什么 ---
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(target)
    } catch (err) {
      if (isNotFound(err)) {
        return fail('FILE_NOT_FOUND', `文件不存在：${checked.display}\n请确认路径拼写；需要列目录的话，用 run_command 跑 ls / dir。`)
      }
      return fail('READ_FAILED', `无法读取 ${checked.display}：${messageOf(err)}`)
    }

    if (info.isDirectory()) {
      return fail('IS_DIRECTORY', `${checked.display} 是一个目录，不是文件。\n要看目录内容请用 run_command 跑 ls / dir。`)
    }

    // --- 读出来 ---
    let buffer: Buffer
    try {
      buffer = await readFile(target)
    } catch (err) {
      return fail('READ_FAILED', `读取 ${checked.display} 失败：${messageOf(err)}`)
    }

    // --- 是不是文本 ---
    if (!looksLikeText(buffer)) {
      return fail(
        'NOT_TEXT',
        `${checked.display} 看起来不是 UTF-8 文本（可能是二进制、压缩包或图片）。\nread_file 只处理文本文件。`,
      )
    }

    const content = buffer.toString('utf8')
    // 按 \r\n 和 \n 都切，并把行尾的 \r 去掉 —— 否则每行末尾都会多一个看不见的字符，
    // 模型复制原文时就会带上它，而去掉它的文件匹配不上
    const allLines = content.split(/\r\n|\n/)

    // 文件以换行结尾时，split 会多出一个空元素。那不是一行真实内容
    const endsWithNewline = /\r?\n$/.test(content)
    const lineCount = endsWithNewline ? Math.max(0, allLines.length - 1) : allLines.length

    const offset = offsetArg.value ?? 1
    if (offset > lineCount && lineCount > 0) {
      return fail(
        'OFFSET_OUT_OF_RANGE',
        `offset=${offset} 超出范围：这个文件一共只有 ${lineCount} 行。\n请把 offset 改到 1 到 ${lineCount} 之间。`,
      )
    }
    if (lineCount === 0) {
      return ok(`${checked.display} 是空文件（0 行）。`)
    }

    const limit = limitArg.value ?? DEFAULT_LIMIT
    const startIndex = offset - 1
    const slice = allLines.slice(startIndex, startIndex + limit)

    const gutter = String(offset + slice.length).length

    /**
     * 逐行累加，超预算就停。
     *
     * 刻意**不**"先拼好再切字符串"：那样会把最后一行切成两半，
     * 而模型可能正拿着那半行去当编辑的原文 —— 切坏一行就是凭空造出一个"匹配不上"。
     */
    const included: string[] = []
    let usedBytes = 0

    for (let i = 0; i < slice.length; i++) {
      const lineNo = offset + i
      let text = slice[i] ?? ''
      let note = ''
      if (text.length > MAX_CHARS_PER_LINE) {
        const cut = text.length - MAX_CHARS_PER_LINE
        text = text.slice(0, MAX_CHARS_PER_LINE)
        note = `…（本行还有 ${cut} 字符未显示）`
      }

      const rendered = `${String(lineNo).padStart(gutter, ' ')} | ${text}${note}`
      const cost = byteLength(rendered) + 1 // +1 是换行

      if (usedBytes + cost > MAX_OUTPUT_BYTES && included.length > 0) break
      included.push(rendered)
      usedBytes += cost
    }

    const readTo = offset + included.length - 1
    const remaining = lineCount - readTo
    const body = included.join('\n')

    const header = `${checked.display}（共 ${lineCount} 行，本次显示第 ${offset}–${readTo} 行）`

    const tail: string[] = []
    if (remaining > 0) {
      tail.push(`还有 ${remaining} 行没读。用 offset=${readTo + 1} 接着读。`)
    } else {
      tail.push('已经读到文件末尾。')
    }
    if (included.length < slice.length) {
      tail.push(`（本次因输出预算提前停止，未读完整段。）`)
    }

    const out = `${header}\n\n${body}\n\n${tail.join('\n')}`
    return ok(out)
  },
}

/**
 * 判断一段字节是不是文本。
 *
 * 用一个硬信号：**UTF-8 合法性**。二进制数据几乎不会是合法 UTF-8，而真正的中文文本是。
 * 这比"找空字节"更准 —— 有些文本里合法地含空字节。
 */
function looksLikeText(buffer: Buffer): boolean {
  return isUtf8(buffer.subarray(0, SNIFF_BYTES))
}

function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ENOENT'
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
