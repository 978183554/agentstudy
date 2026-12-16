/**
 * `run_command` —— 跑一条命令，把结果带回来。
 *
 * 这个工具是**闭环的最后一环**：read 让它知道现状，edit 让它能改，
 * 而 run 让它能**验证自己改对没有**。缺了它，agent 只能闭着眼睛改代码。
 *
 * 四件必须做对的事：
 *
 * 1. **杀掉整棵进程树。** 真正的活在子进程里 —— `npm test` 会派生出 node，
 *    node 再派生子进程。只杀 shell 等于没杀，留下的是孤儿：占端口、继续改文件，
 *    而 agent 已经宣称"停了"。这是 AGENTS.md 硬约束 8 里"不留后台僵尸进程"。
 *
 * 2. **命令失败 ≠ 工具失败。** 退出码非零是**有效信息**，要原样喂回模型让它自己修；
 *    `isError` 留给"工具本身没干成"（起不来、超时、越界被拒）。
 *
 * 3. **输出必须有界，而且头尾都要留。** 错误信息通常在末尾 ——
 *    只保留开头会把最有用的一半丢掉。省略了多少必须说清（静默截断比不截断更危险）。
 *
 * 4. **Windows 上的编码。** cmd 和老版 PowerShell 默认按系统代码页（简体中文是 GBK）输出，
 *    按 UTF-8 硬解就是乱码。**乱码喂给模型等于没有输出。**
 *    做法：先按严格 UTF-8 解，解不动就回落 GBK —— 两种编码都能正确读出来。
 */

import { spawn } from 'node:child_process'
import { checkPath } from './paths.ts'
import { truncateText } from './truncate.ts'
import {
  fail,
  isReadOnly,
  ok,
  optionalInt,
  requireString,
  type ToolDefinition,
  type ToolResult,
} from './types.ts'

/** 默认超时。够跑测试，又不至于让会话卡死 */
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
/** 输出预算：整体一段，头尾各占一半 */
const MAX_OUTPUT_BYTES = 30_000
/** 环境变量里这些名字不传给子进程 */
const SECRET_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN|CREDENTIAL/i
/** 确认死亡时轮询的间隔与上限 */
const DEATH_POLL_INTERVAL_MS = 30
const DEATH_POLL_ATTEMPTS = 200

export const runCommandTool: ToolDefinition = {
  mutates: false,
  audience: ['worker'],

  spec: {
    name: 'run_command',
    description: [
      '在当前工作目录里运行一条 shell 命令，返回退出码、标准输出和标准错误。',
      '用它来跑测试、构建、搜索文件（例如 rg）、查看目录。',
      '**退出码非零不代表调用失败** —— 那说明命令跑了但结果不理想，你应该读它的输出并据此修改。',
      '输出过长时会被截断，头尾都会保留。',
      '命令有超时；超时会被连同它的子进程一起终止。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要运行的命令。Windows 上由 cmd.exe 执行。' },
        cwd: {
          type: 'string',
          description: '在哪个目录运行。省略则为会话的工作目录。必须在工作目录范围内。',
        },
        timeout_ms: {
          type: 'integer',
          description: `超时毫秒数，默认 ${DEFAULT_TIMEOUT_MS}，上限 ${MAX_TIMEOUT_MS}。`,
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    // 只读模式下一律拒绝命令：shell 能做的不只是"读"，没法可靠地把一条命令分类成只读
    if (isReadOnly(ctx.mode)) {
      return fail(
        'PATH_READ_ONLY',
        [
          '拒绝执行命令：当前会话是只读模式（或尚未设置权限模式）。',
          '只读模式下只能读、不能改文件，也不能执行命令。',
          '如果确实需要跑命令，请让用户把权限模式切到「可写工作区」。',
        ].join('\n'),
      )
    }

    const cmdArg = requireString(args, 'command')
    if (!cmdArg.ok) return fail('ARGS_INVALID', cmdArg.message)

    const timeoutArg = optionalInt(args, 'timeout_ms', { min: 1000, max: MAX_TIMEOUT_MS })
    if (!timeoutArg.ok) return fail('ARGS_INVALID', timeoutArg.message)

    // cwd 走**同一套边界检查** —— 命令的工作目录和读写文件受同一个边界约束
    let cwd = ctx.workspace
    if (args['cwd'] !== undefined && args['cwd'] !== null) {
      const cwdArg = requireString(args, 'cwd')
      if (!cwdArg.ok) return fail('ARGS_INVALID', cwdArg.message)
      const checked = checkPath(ctx.workspace, cwdArg.value)
      if (!checked.ok) return fail(checked.code as never, checked.text)
      cwd = checked.path
    }

    const timeoutMs = timeoutArg.value ?? ctx.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    const command = cmdArg.value

    return await execute(command, cwd, timeoutMs, ctx.signal)
  },
}

async function execute(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ToolResult> {
  if (signal.aborted) {
    return fail('COMMAND_ABORTED', '命令还没开始就被取消了。')
  }

  const isWindows = process.platform === 'win32'

  /**
   * 怎么把命令交给 shell —— 这里有个实测出来的、非常容易踩的坑。
   *
   * Windows 上 `cmd.exe /s /c "命令"` 的引号规则和 Node 的参数转义会互相打架：
   *
   *   - 直接传 `['/d','/s','/c', command]`：Node 会把命令里**内层的引号转义成 `\"`**，
   *     cmd 拿到之后拼成 `\"C:\Program Files\...\"`，于是报"不是内部或外部命令"。
   *     → **任何带引号的命令都会失败**（路径里带空格的命令首当其冲）。
   *   - 加上 `windowsVerbatimArguments: true`（让 Node 原样传递）还不够，
   *     因为 cmd 的 `/s` 会把**最外层**那对引号剥掉，内层引号仍然错位。
   *   - 正确的组合是：**命令外面再套一层引号** + **让 Node 不做任何转义**。
   *     这样 cmd 拿到 `"…"`，按 `/s` 的规则剥掉外层、内层原样保留。
   *
   * 这四种组合都在本机实测过，只有最后一种能跑通带引号的命令。
   */
  const shell = isWindows ? 'cmd.exe' : '/bin/sh'
  const shellArgs = isWindows ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command]

  const child = spawn(shell, shellArgs, {
    cwd,
    env: scrubbedEnv(),
    // 不用 shell: true —— 那会把命令再交给一层 shell，我们就管不住进程树了
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    // 只在 Windows 上需要；POSIX 传了会有别的含义，所以按平台给
    ...(isWindows ? { windowsVerbatimArguments: true } : {}),
  })


  /**
   * 收集输出时**头尾都要留**。
   *
   * 这里有个容易写错的坑：如果只是"保留前 N 字节、多了就丢"，那么丢掉的恰好是
   * **末尾** —— 而命令的报错几乎总是在末尾。于是后面再怎么"头尾截断"也救不回来，
   * 因为它截的是被砍掉一截的中间段。
   *
   * 所以收集阶段就用两段缓冲：头部填满之后，新的进尾部并丢弃尾部最老的。
   */
  const headCap = MAX_OUTPUT_BYTES * 2
  const tailCap = MAX_OUTPUT_BYTES * 2
  const stdoutHead: Buffer[] = []
  const stdoutTail: Buffer[] = []
  const stderrHead: Buffer[] = []
  const stderrTail: Buffer[] = []

  const collect = (
    chunk: Buffer,
    head: Buffer[],
    tail: Buffer[],
    counter: { total: number; headBytes: number },
  ): void => {
    counter.total += chunk.length
    let rest = chunk
    if (counter.headBytes < headCap) {
      const room = headCap - counter.headBytes
      const take = rest.subarray(0, room)
      head.push(take)
      counter.headBytes += take.length
      rest = rest.subarray(take.length)
    }
    if (rest.length === 0) return
    tail.push(rest)
    let tailBytes = tail.reduce((sum, b) => sum + b.length, 0)
    // 尾部超了就丢最老的 —— 保住的永远是"最近的输出"
    while (tailBytes > tailCap && tail.length > 1) {
      const dropped = tail.shift()
      tailBytes -= dropped?.length ?? 0
    }
  }

  const stdoutCounter = { total: 0, headBytes: 0 }
  const stderrCounter = { total: 0, headBytes: 0 }

  child.stdout?.on('data', (chunk: Buffer) => collect(chunk, stdoutHead, stdoutTail, stdoutCounter))
  child.stderr?.on('data', (chunk: Buffer) => collect(chunk, stderrHead, stderrTail, stderrCounter))

  let timedOut = false
  let aborted = false
  let spawnError: Error | null = null

  child.on('error', (err) => {
    spawnError = err
  })

  const onAbort = (): void => {
    aborted = true
    void killTree(child)
  }
  signal.addEventListener('abort', onAbort, { once: true })

  const timer = setTimeout(() => {
    timedOut = true
    void killTree(child)
  }, timeoutMs)

  /**
   * 等命令结束 —— **以 `exit` 为准，不以 `close` 为准。**
   *
   * 这两个事件的区别在本机实测过，而且区别很要命：
   *   - `exit`  = 进程退出了
   *   - `close` = 进程退出**并且**它的 stdout/stderr 流也关了
   *
   * 管道是**被子进程继承**的。所以只要命令派生出的某个进程还活着（哪怕 shell 已经退出），
   * 那两个管道就一直开着，`close` 会**永远不触发** —— 等它就会把整个工具卡死。
   *
   * 实际后果：中止一个 `npm test` 之类的命令时，界面上"停止"点了没反应，几分钟后才超时。
   * 这正是验收脚本抓出来的（超时路径正常、中止路径卡死）。
   *
   * 所以两个事件谁先来算谁，并且用 once 语义防重复结算。
   */
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      let settled = false
      const settle = (code: number | null, sig: NodeJS.Signals | null): void => {
        if (settled) return
        settled = true
        resolve({ code, signal: sig })
      }
      child.once('exit', (code, sig) => settle(code, sig))
      child.once('close', (code, sig) => settle(code, sig))
      child.once('error', () => settle(null, null))
    },
  )

  clearTimeout(timer)
  signal.removeEventListener('abort', onAbort)

  // 无论怎么结束，都要确认进程真的没了。不确认就宣称"已停止"会留下孤儿
  await waitForDeath(child)

  if (spawnError !== null) {
    return fail(
      'COMMAND_FAILED',
      [`命令起不来：${(spawnError as Error).message}`, `命令是：${command}`].join('\n'),
    )
  }

  const stdoutBuffer = Buffer.concat([...stdoutHead, ...stdoutTail])
  const stderrBuffer = Buffer.concat([...stderrHead, ...stderrTail])
  const stdout = decodeConsole(stdoutBuffer)
  const stderr = decodeConsole(stderrBuffer)

  /** 收集阶段丢掉了多少（头尾缓冲之外的部分） */
  const stdoutDropped = Math.max(0, stdoutCounter.total - stdoutBuffer.length)
  const stderrDropped = Math.max(0, stderrCounter.total - stderrBuffer.length)

  if (aborted) {
    const partial = renderOutput(stdout, stdoutDropped, stderr, stderrDropped)
    return fail(
      'COMMAND_ABORTED',
      [`命令被取消了（用户点了停止）。`, `命令：${command}`, partial].filter((s) => s.length > 0).join('\n\n'),
    )
  }

  if (timedOut) {
    const partial = renderOutput(stdout, stdoutDropped, stderr, stderrDropped)
    return fail(
      'COMMAND_TIMEOUT',
      [
        `命令超时（${timeoutMs} 毫秒），已经被连同它的子进程一起终止。`,
        `命令：${command}`,
        '如果它本来就需要更久，请在下次调用时把 timeout_ms 调大。',
        partial,
      ]
        .filter((s) => s.length > 0)
        .join('\n\n'),
    )
  }

  // ---- 正常结束（退出码可能非零，但那不是工具失败）----
  const exitCode = exit.code ?? (exit.signal === null ? -1 : 128)

  const sections: string[] = [`命令：${command}`, `退出码：${exitCode}`]
  const output = renderOutput(stdout, stdoutDropped, stderr, stderrDropped)
  if (output.length > 0) sections.push(output)

  if (exitCode !== 0 && output.length === 0) {
    sections.push('（命令没有产生任何输出。）')
  }

  return ok(sections.join('\n'))
}

/**
 * 把 stdout/stderr 拼成给模型看的一段。
 *
 * 两层截断要分开报：一层是**收集阶段**丢掉的（头尾缓冲之外），
 * 一层是**渲染阶段**为了压到预算里丢掉的。两个数字都告诉模型，它才知道自己看的不是全部。
 */
function renderOutput(
  stdout: string,
  stdoutDropped: number,
  stderr: string,
  stderrDropped: number,
): string {
  const parts: string[] = []

  if (stdout.length > 0 || stdoutDropped > 0) {
    parts.push(`标准输出：\n${windowed(stdout, stdoutDropped)}`)
  }
  if (stderr.length > 0 || stderrDropped > 0) {
    parts.push(`标准错误：\n${windowed(stderr, stderrDropped)}`)
  }

  return parts.join('\n\n')
}

function windowed(text: string, collectionDropped: number): string {
  if (text.length === 0 && collectionDropped === 0) return '(空)'

  const result = truncateText(text, {
    maxBytes: MAX_OUTPUT_BYTES,
    keep: 'head-tail',
    headBytes: Math.floor(MAX_OUTPUT_BYTES / 2),
    retriever: '缩小输出范围（比如换用更精确的匹配、加上路径过滤）。',
  })

  const notices: string[] = []
  if (result.truncated) notices.push(`（输出过长，中间省略了 ${result.omittedBytes} 字节，头尾均已保留。）`)
  if (collectionDropped > 0) {
    notices.push(`（另有 ${collectionDropped} 字节因总量过大未被收集，此处显示的是头尾部分。）`)
  }

  return notices.length === 0 ? result.text : `${result.text}\n\n${notices.join('\n')}`
}

/**
 * 解码控制台输出。
 *
 * 顺序是刻意的：**先按严格 UTF-8 试**。能解通就说明命令输出的是 UTF-8
 * （现代工具、我们设过代码页的 pwsh 都是）；解不通说明是系统代码页（简体中文是 GBK），
 * 那就用 GBK 解。两种都能正确读出来，而不是吐一堆替换字符给模型。
 */
export function decodeConsole(bytes: Buffer): string {
  if (bytes.length === 0) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    try {
      return new TextDecoder('gbk').decode(bytes)
    } catch {
      // 连 GBK 都解不了：退回宽松 UTF-8。乱码总比什么都没有强，但这是最后手段
      return bytes.toString('utf8')
    }
  }
}

/** 洗掉可能带凭据的环境变量 */
function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (SECRET_ENV_PATTERN.test(key)) continue
    // DSH_* 是宿主自己的命名空间，不该泄漏给被调用的命令
    if (key.startsWith('DSH_')) continue
    env[key] = value
  }
  return env
}

/**
 * 终止整棵进程树。
 *
 * ## 顺序是踩坑踩出来的，别改
 *
 * Windows 上的关键事实（都在本机实测过）：
 *
 * 1. `child.kill()` 只终止**直接子进程**（那个 shell）。shell 一死，它启动的其他进程
 *    就地脱离，继续跑 —— 而真正的活通常就在它们身上（`npm test` → node → 跑测试的 node）。
 *
 * 2. **`taskkill /T` 靠 PID 找树根。树根一死，它就找不到任何东西了**
 *    （实测报 `The process "…" not found`）。
 *
 * 3. 所以顺序只能是：**先在 shell 还活着的时候 `taskkill /T` 扫掉整棵树**，
 *    然后才轮到 `child.kill()` 收尾。
 *    先杀根再扫树的写法看着更"温和"，实际会漏掉全部子孙 —— 这个顺序我写反过一次，
 *    验收脚本抓出来了（孙进程在"已停止"之后继续跑了 6 秒以上）。
 *
 * 4. `taskkill` 在这台受限环境的沙箱里**是能用的**（会打印 Successfully terminated）。
 *    之前以为它被拒绝访问，那是另一个场景（它不是被终止进程的父进程时）。
 */
async function killTree(child: ReturnType<typeof spawn>): Promise<boolean> {
  const pid = child.pid
  if (pid === undefined) return true

  if (process.platform !== 'win32') {
    // POSIX 有真正的进程组：负 PID 一次收掉整组。同样要在组长还活着时下手
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // 已经死了
      }
    }
    return await waitForDeath(child, 40)
  }

  // --- Windows：先扫树，再收尾 ---

  // 1) 趁 shell 还活着，按 PID 清掉整棵树（/T = tree）
  await new Promise<void>((resolve) => {
    let killer: ReturnType<typeof spawn>
    try {
      killer = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' })
    } catch {
      resolve()
      return
    }
    killer.once('exit', () => resolve())
    killer.once('error', () => resolve())
    // 别让 taskkill 自己挂住
    setTimeout(resolve, 5000).unref()
  })

  // 2) 再确保直接子进程也死了（taskkill 找不到时，句柄仍然能用）
  try {
    child.kill('SIGKILL')
  } catch {
    // 句柄已失效 == 它已经死了
  }

  // 3) 轮询确认
  return await waitForDeath(child)
}

/** 轮询确认进程真的没了。返回 true 表示确认死亡 */
function waitForDeath(child: ReturnType<typeof spawn>, attempts = DEATH_POLL_ATTEMPTS): Promise<boolean> {
  const pid = child.pid
  if (pid === undefined) return Promise.resolve(true)

  return new Promise((resolve) => {
    let tries = 0
    const tick = (): void => {
      tries += 1
      if (!isAlive(pid)) {
        resolve(true)
        return
      }
      if (tries >= attempts) {
        resolve(false)
        return
      }
      setTimeout(tick, DEATH_POLL_INTERVAL_MS)
    }
    tick()
  })
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // ESRCH = 不存在；EPERM = 存在但没权限（仍然算活着）
    return (err as { code?: string }).code === 'EPERM'
  }
}
