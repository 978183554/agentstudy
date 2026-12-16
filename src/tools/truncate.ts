/**
 * 统一截断机制 —— 所有工具的"输出上界"都走这里。
 *
 * 为什么必须是统一的一份（见 SPEC.md 第 7 节第 3 条）：
 * 如果每个工具自己截断，迟早会出现"read_file 截断时说明白了、run_command 截断时没说"。
 * 而**静默截断比不截断更危险** —— 模型会以为自己看到了全部，然后基于残缺信息下结论。
 *
 * 三条规矩：
 *   1. **明确标记省略**：省略了多少字节 / 多少行，说清楚
 *   2. **给出取回办法**：调用方补分页参数，或者拿到落盘路径
 *   3. **切口不能切坏字符**：切出来的必须仍是合法 UTF-8
 *
 * 关于第 3 条的实现取舍：按**字节**切，但切点必须落在 UTF-8 的字符边界上。
 * 做法是拿切出来的字节去解码，如果出现了替换字符（U+FFFD），说明切到了一个字符中间，
 * 就往回退一两个字节。代价是切点附近最多少给 3 个字节 —— 换来的是"永远不吐乱码"。
 */

/** 一个 U+FFFD 替换字符 */
const REPLACEMENT = '\uFFFD'

export type KeepWindow = 'head' | 'tail' | 'head-tail'

export interface TruncateSpec {
  /** 内容总字节数超过它就截断 */
  readonly maxBytes: number
  /** 保留哪一端。工具报错常在末尾，所以命令类输出一般用 head-tail */
  readonly keep: KeepWindow
  /** keep = head-tail 时，头部占多少字节（其余给尾部） */
  readonly headBytes?: number
  /** 省略提示里镶的"怎么取回更多"那句话，由调用方给（它才知道分页参数） */
  readonly retriever?: string
}

export interface TruncateResult {
  readonly text: string
  readonly truncated: boolean
  readonly omittedBytes: number
  /** 省略发生在头部还是尾部（head-tail 时两端都可能，这里是 true 表示两端都有省略） */
  readonly omittedHead: boolean
  readonly omittedTail: boolean
  /** 可以直接拼到结果末尾的提示句；没截断时为 null */
  readonly notice: string | null
}

/** 字节长度。用 Buffer 算，不用 length —— 中文一个字是 3 字节，length 给的是 1 */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 从 `bytes` 的某个位置开始取，回退到最近的字符边界。
 *
 * 返回实际使用的字节偏移量，保证 `buffer.subarray(offset)` 是合法 UTF-8 的开头。
 */
function snapToCharBoundary(buffer: Buffer, offset: number): number {
  let at = Math.max(0, Math.min(offset, buffer.length))
  // 最多回退 3 个字节：UTF-8 单字符最长 4 字节，所以最多错位 3 个
  for (let back = 0; back <= 3 && at > 0; back++) {
    const candidate = at - back
    if (candidate === 0) return 0
    const decoded = buffer.subarray(candidate).toString('utf8')
    if (!decoded.startsWith(REPLACEMENT)) return candidate
  }
  return at
}

/** 同理，找"结束位置"的字符边界：从偏移往前退，直到结尾不出现替换字符 */
function snapEndBoundary(buffer: Buffer, offset: number): number {
  let at = Math.max(0, Math.min(offset, buffer.length))
  for (let back = 0; back <= 3 && at > 0; back++) {
    const candidate = at - back
    const decoded = buffer.subarray(0, candidate).toString('utf8')
    if (!decoded.endsWith(REPLACEMENT)) return candidate
  }
  return at
}

/**
 * 按预算裁剪一段文本。
 *
 * 输入是字符串、按字节算预算，因为上下文成本是字节（≈token）决定的，
 * 而字符数和字节数在中文/emoji 面前差得很远。
 */
export function truncateText(text: string, spec: TruncateSpec): TruncateResult {
  const buffer = Buffer.from(text, 'utf8')
  const total = buffer.length

  if (total <= spec.maxBytes) {
    return {
      text,
      truncated: false,
      omittedBytes: 0,
      omittedHead: false,
      omittedTail: false,
      notice: null,
    }
  }

  const keep = spec.keep

  if (keep === 'head') {
    const end = snapEndBoundary(buffer, spec.maxBytes)
    const kept = buffer.subarray(0, end).toString('utf8')
    const omittedBytes = total - end
    return {
      text: kept,
      truncated: true,
      omittedBytes,
      omittedHead: false,
      omittedTail: true,
      notice: noticeOf(omittedBytes, 'tail', spec.retriever),
    }
  }

  if (keep === 'tail') {
    const start = snapToCharBoundary(buffer, total - spec.maxBytes)
    const kept = buffer.subarray(start).toString('utf8')
    const omittedBytes = start
    return {
      text: kept,
      truncated: true,
      omittedBytes,
      omittedHead: true,
      omittedTail: false,
      notice: noticeOf(omittedBytes, 'head', spec.retriever),
    }
  }

  // head-tail：两端各留一段，中间挖掉。目的是既保住"开头在讲什么"，也保住"最后报了什么错"
  const headBudget = Math.min(spec.headBytes ?? Math.floor(spec.maxBytes / 2), spec.maxBytes)
  const tailBudget = Math.max(0, spec.maxBytes - headBudget)

  const headEnd = snapEndBoundary(buffer, headBudget)
  const tailStart = snapToCharBoundary(buffer, total - tailBudget)

  // 极端情况：预算太小导致两段重叠，退化成一个窗口，别拼出重复内容
  if (tailStart <= headEnd) {
    const end = snapEndBoundary(buffer, spec.maxBytes)
    const kept = buffer.subarray(0, end).toString('utf8')
    const omittedBytes = total - end
    return {
      text: kept,
      truncated: true,
      omittedBytes,
      omittedHead: false,
      omittedTail: true,
      notice: noticeOf(omittedBytes, 'tail', spec.retriever),
    }
  }

  const headText = buffer.subarray(0, headEnd).toString('utf8')
  const tailText = buffer.subarray(tailStart).toString('utf8')
  const omittedBytes = tailStart - headEnd

  return {
    // 用一行明确的省略标记把两段连起来，而不是让它们看起来是连续的
    text: `${headText}\n\n…（此处省略 ${omittedBytes} 字节）…\n\n${tailText}`,
    truncated: true,
    omittedBytes,
    omittedHead: false,
    omittedTail: false,
    notice: noticeOf(omittedBytes, 'middle', spec.retriever),
  }
}

function noticeOf(omittedBytes: number, where: 'head' | 'tail' | 'middle', retriever?: string): string {
  const position = where === 'head' ? '开头' : where === 'tail' ? '末尾' : '中间'
  const base = `（已省略${position} ${omittedBytes} 字节）`
  return retriever === undefined ? base : `${base}。${retriever}`
}

/**
 * 按行截断，保留头尾。
 *
 * 命令输出、文件内容都更适合按行说话 —— 省略多少行比省略多少字节对模型更有意义。
 */
export function truncateLines(
  lines: readonly string[],
  spec: { readonly maxLines: number; readonly keep: KeepWindow; readonly headLines?: number; readonly retriever?: string },
): { readonly lines: readonly string[]; readonly omittedLines: number; readonly notice: string | null } {
  const total = lines.length
  if (total <= spec.maxLines) {
    return { lines, omittedLines: 0, notice: null }
  }

  if (spec.keep === 'head') {
    const omittedLines = total - spec.maxLines
    return {
      lines: lines.slice(0, spec.maxLines),
      omittedLines,
      notice: lineNotice(omittedLines, 'tail', spec.retriever),
    }
  }

  if (spec.keep === 'tail') {
    const omittedLines = total - spec.maxLines
    return {
      lines: lines.slice(total - spec.maxLines),
      omittedLines,
      notice: lineNotice(omittedLines, 'head', spec.retriever),
    }
  }

  const headLines = Math.min(spec.headLines ?? Math.floor(spec.maxLines / 2), spec.maxLines)
  const tailLines = Math.max(0, spec.maxLines - headLines)
  const omittedLines = total - headLines - tailLines

  if (tailLines === 0 || omittedLines <= 0) {
    return {
      lines: lines.slice(0, spec.maxLines),
      omittedLines: Math.max(0, total - spec.maxLines),
      notice: lineNotice(Math.max(0, total - spec.maxLines), 'tail', spec.retriever),
    }
  }

  return {
    lines: [...lines.slice(0, headLines), `…（此处省略 ${omittedLines} 行）…`, ...lines.slice(total - tailLines)],
    omittedLines,
    notice: lineNotice(omittedLines, 'middle', spec.retriever),
  }
}

function lineNotice(omittedLines: number, where: 'head' | 'tail' | 'middle', retriever?: string): string {
  const position = where === 'head' ? '开头' : where === 'tail' ? '末尾' : '中间'
  const base = `（已省略${position} ${omittedLines} 行）`
  return retriever === undefined ? base : `${base}。${retriever}`
}
