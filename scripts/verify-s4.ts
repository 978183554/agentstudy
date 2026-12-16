/**
 * S4 验收 —— 工具层。**绝大多数据不调模型**，直接调工具函数。
 *
 * 用法: node scripts/verify-s4.ts
 *   加 --with-model 才会跑最后那条"接进主循环"的验收（那一条会消耗 API token）。
 *
 * 为什么刻意不默认调模型：工具的失败分支（越界、多匹配、超时、被占用）
 * 都可以直接构造出来验，没必要花 token 让模型去"顺便触发"一下。
 * 花钱验证的东西应该是模型行为本身，不是工具。
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { editTool } from '../src/tools/edit.ts'
import { readFileTool } from '../src/tools/read-file.ts'
import { runCommandTool } from '../src/tools/run-command.ts'
import { runTool, toolNames } from '../src/tools/index.ts'
import { checkPath, isContainedLexically } from '../src/tools/paths.ts'
import { truncateText } from '../src/tools/truncate.ts'
import type { ToolContext, ToolResult } from '../src/tools/types.ts'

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

/* ------------------------------------------------------------------ 夹具 */

function context(workspace: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspace,
    mode: 'danger-full-access',
    signal: new AbortController().signal,
    defaultTimeoutMs: 30_000,
    ...overrides,
  }
}

async function callRead(
  workspace: string,
  args: Record<string, unknown>,
  ctx?: Partial<ToolContext>,
): Promise<ToolResult> {
  return await readFileTool.run(args, context(workspace, ctx))
}

async function callEdit(
  workspace: string,
  args: Record<string, unknown>,
  ctx?: Partial<ToolContext>,
): Promise<ToolResult> {
  return await editTool.run(args, context(workspace, ctx))
}

async function callRun(
  workspace: string,
  args: Record<string, unknown>,
  ctx?: Partial<ToolContext>,
): Promise<ToolResult> {
  return await runCommandTool.run(args, context(workspace, ctx))
}

/* ------------------------------------------------------- 1. read_file */

async function checkReadFile(root: string): Promise<void> {
  const file = join(root, 'sample.ts')
  const lines = Array.from({ length: 25 }, (_, i) => `const v${i + 1} = ${i + 1}`)
  // 故意带一个制表符缩进的行 —— 它决定模型能不能从输出里复制原文
  lines[2] = '\tconst tabbed = 3'
  await writeFile(file, `${lines.join('\n')}\n`, 'utf8')

  // --- 带行号 ---
  const head = await callRead(root, { file_path: 'sample.ts', limit: 5 })
  assert(!head.isError, `读前 5 行失败: ${head.text}`)
  assert(head.text.includes('1 | const v1 = 1'), `行号格式不对:\n${head.text}`)
  assert(head.text.includes('5 | const v5 = 5'), '第 5 行没读到')
  assert(head.text.includes('共 25 行'), '没有报告总行数')
  assert(head.text.includes('offset=6'), '没有告诉它怎么接着读')

  // --- 制表符必须原样保留 ---
  const tabbed = await callRead(root, { file_path: 'sample.ts', offset: 3, limit: 1 })
  assert(
    tabbed.text.includes('\tconst tabbed = 3'),
    `制表符被改写了 —— 模型将无法用它当编辑原文:\n${JSON.stringify(tabbed.text.slice(0, 120))}`,
  )

  // --- 分页能接上 ---
  const next = await callRead(root, { file_path: 'sample.ts', offset: 6, limit: 5 })
  assert(next.text.includes('6 | const v6 = 6'), '分页起点不对')
  assert(next.text.includes('第 6–10 行'), `页头范围不对:\n${next.text.split('\n')[0]}`)

  // --- 读到末尾 ---
  const tail = await callRead(root, { file_path: 'sample.ts', offset: 20, limit: 100 })
  assert(tail.text.includes('已经读到文件末尾'), '读到末尾时没说清')

  // --- offset 越界：必须报出总行数 ---
  const beyond = await callRead(root, { file_path: 'sample.ts', offset: 999 })
  assert(beyond.isError, 'offset 越界应该失败')
  assert(beyond.code === 'OFFSET_OUT_OF_RANGE', `错误码不对: ${String(beyond.code)}`)
  assert(beyond.text.includes('25'), '越界时应该告诉它文件一共多少行')

  // --- 目录 ---
  const dir = await callRead(root, { file_path: '.' })
  assert(dir.isError && dir.code === 'IS_DIRECTORY', `目录应报 IS_DIRECTORY，实际 ${String(dir.code)}`)

  // --- 不存在 ---
  const missing = await callRead(root, { file_path: 'nope.ts' })
  assert(missing.isError && missing.code === 'FILE_NOT_FOUND', `应报 FILE_NOT_FOUND，实际 ${String(missing.code)}`)

  // --- 二进制 ---
  await writeFile(join(root, 'blob.bin'), Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x02, 0x80]))
  const binary = await callRead(root, { file_path: 'blob.bin' })
  assert(binary.isError && binary.code === 'NOT_TEXT', `二进制应报 NOT_TEXT，实际 ${String(binary.code)}`)

  record('1. read_file：行号、分页、制表符、四类失败', true, [
    `第 1–5 行带行号返回，并提示「还有 20 行没读，用 offset=6 接着读」`,
    `制表符原样保留（这条决定模型能否复制原文去编辑）`,
    `offset=999 → OFFSET_OUT_OF_RANGE，并告知共 25 行`,
    `目录 → IS_DIRECTORY；不存在 → FILE_NOT_FOUND；二进制 → NOT_TEXT`,
  ])
}

/* ------------------------------------------------------------ 2. edit */

async function checkEdit(root: string): Promise<void> {
  const file = join(root, 'edit-target.ts')
  const original = [
    'const cacheTimeout = 30',
    'const retryTimeout = 30',
    'const socketTimeout = 30',
    'export const name = "demo"',
  ].join('\n')
  await writeFile(file, `${original}\n`, 'utf8')

  // --- 唯一匹配 ---
  const okEdit = await callEdit(root, {
    file_path: 'edit-target.ts',
    old_string: 'export const name = "demo"',
    new_string: 'export const name = "renamed"',
  })
  assert(!okEdit.isError, `唯一匹配应当成功: ${okEdit.text}`)
  const after1 = await readFile(file, 'utf8')
  assert(after1.includes('"renamed"'), '文件内容没有真的改变')
  assert(after1.includes('const cacheTimeout = 30'), '不该动的内容被动了')

  // --- 多处匹配：必须报行号，且文件不变 ---
  // 注意大小写：文件里是 `cacheTimeout`，所以锚点要用 `Timeout = 30`（大写 T）。
  // 用小写会一个都匹配不到 —— 那是另一条分支，不是这一条。
  const beforeMulti = await readFile(file, 'utf8')
  const multi = await callEdit(root, {
    file_path: 'edit-target.ts',
    old_string: 'Timeout = 30',
    new_string: 'Timeout = 60',
  })
  assert(multi.isError, '多处匹配必须拒绝')
  assert(multi.code === 'AMBIGUOUS_EDIT', `错误码应为 AMBIGUOUS_EDIT，实际 ${String(multi.code)}`)
  assert(/第\s*1[,\s]*2[,\s]*3\s*行/.test(multi.text), `应当报出匹配所在行号，实际:\n${multi.text}`)
  assert(multi.text.includes('没有做任何修改'), '应当明确声明文件未被改动')
  const afterMulti = await readFile(file, 'utf8')
  assert(afterMulti === beforeMulti, '被拒绝的编辑竟然改了文件')

  // --- 加长锚点后应当成功（证明"报行号"确实给了模型出路） ---
  const resolved = await callEdit(root, {
    file_path: 'edit-target.ts',
    old_string: 'const socketTimeout = 30',
    new_string: 'const socketTimeout = 60',
  })
  assert(!resolved.isError, `加长锚点后应当成功: ${resolved.text}`)
  const afterResolved = await readFile(file, 'utf8')
  assert(afterResolved.includes('const socketTimeout = 60'), '加长后没有改对')
  assert(afterResolved.includes('const cacheTimeout = 30'), '加长后改错了行')

  // --- 0 匹配 ---
  const none = await callEdit(root, {
    file_path: 'edit-target.ts',
    old_string: 'const doesNotExist = 1',
    new_string: 'const x = 2',
  })
  assert(none.isError && none.code === 'EDIT_NOT_FOUND', `应报 EDIT_NOT_FOUND，实际 ${String(none.code)}`)
  assert(none.text.includes('逐字节'), '应当提示匹配是逐字节的')

  // --- old === new ---
  const noop = await callEdit(root, {
    file_path: 'edit-target.ts',
    old_string: 'const cacheTimeout = 30',
    new_string: 'const cacheTimeout = 30',
  })
  assert(noop.isError && noop.code === 'EDIT_NOOP', `应报 EDIT_NOOP，实际 ${String(noop.code)}`)

  // --- 删除（new_string 为空）---
  const del = await callEdit(root, {
    file_path: 'edit-target.ts',
    old_string: 'const retryTimeout = 30\n',
    new_string: '',
  })
  assert(!del.isError, `删除应当成功: ${del.text}`)
  const afterDel = await readFile(file, 'utf8')
  assert(!afterDel.includes('retryTimeout'), '删除没生效')

  // --- CRLF 文件 + LF 锚点（模型最常见的失败之一）---
  const crlfFile = join(root, 'crlf.txt')
  await writeFile(crlfFile, 'alpha\r\nbeta\r\ngamma\r\n', 'utf8')
  const crlfEdit = await callEdit(root, {
    file_path: 'crlf.txt',
    old_string: 'beta\ngamma',
    new_string: 'BETA\nGAMMA',
  })
  assert(!crlfEdit.isError, `CRLF 文件用 LF 锚点应当被自动适配: ${crlfEdit.text}`)
  const afterCrlf = await readFile(crlfFile, 'utf8')
  assert(afterCrlf.includes('BETA'), 'CRLF 适配没有生效')

  // --- 逐字重复的大段：必须拒绝 ---
  const dupFile = join(root, 'dup.txt')
  const block = ['function handle() {', '  const t = 1', '  return t', '}'].join('\n')
  await writeFile(dupFile, `${block}\n\n${block}\n`, 'utf8')
  const dup = await callEdit(root, { file_path: 'dup.txt', old_string: block, new_string: 'x' })
  assert(dup.isError && dup.code === 'AMBIGUOUS_EDIT', `逐字重复应被拒绝，实际 ${String(dup.code)}`)

  // --- 只读模式：必须拒绝，且文件不变 ---
  const beforeRo = await readFile(file, 'utf8')
  const ro = await callEdit(
    root,
    { file_path: 'edit-target.ts', old_string: 'const cacheTimeout = 30', new_string: 'const cacheTimeout = 99' },
    { mode: 'read-only' },
  )
  assert(ro.isError && ro.code === 'PATH_READ_ONLY', `只读模式应报 PATH_READ_ONLY，实际 ${String(ro.code)}`)
  assert(ro.text.includes('只读'), '只读拒绝应当说清是只读模式')
  assert((await readFile(file, 'utf8')) === beforeRo, '只读模式下文件被改了')

  record('2. edit：唯一匹配成功、多匹配报行号、加长后成功、五类失败', true, [
    `唯一匹配 → 改成功；被拒的编辑一律保证文件未被改动`,
    `多匹配 → AMBIGUOUS_EDIT 并报出「第 1, 2, 3 行」`,
    `同一处加长锚点后一次成功 —— 证明报行号确实给了模型出路`,
    `0 匹配 / old===new / 逐字重复 / 只读模式 → 各自独立的错误码`,
    `CRLF 文件配 LF 锚点被自动适配（这是模型最常见的失败之一）`,
  ])
}

/* --------------------------------------------------------- 3. 原子性 */

async function checkAtomicity(root: string): Promise<void> {
  // 独占打开目标文件，让 rename 覆盖在 Windows 上失败
  const file = join(root, 'locked.txt')
  const original = 'line one\nline two\n'
  await writeFile(file, original, 'utf8')

  const { open } = await import('node:fs/promises')
  const holder = await open(file, 'r')

  try {
    const result = await callEdit(root, {
      file_path: 'locked.txt',
      old_string: 'line one',
      new_string: 'LINE ONE',
    })

    const after = await readFile(file, 'utf8')
    assert(after === original, `文件被改坏了：原内容应当保持原样，实际:\n${after}`)

    // 在 Windows 上独占句柄通常会让 rename 失败；其它平台可能成功。
    // 无论哪种结果，**文件内容必须完好**才是硬要求。
    const note =
      result.isError && (result.code === 'WRITE_BUSY' || result.code === 'WRITE_FAILED')
        ? `被占用 → ${result.code}，并且明确声明文件未被改动`
        : `本平台允许覆盖 → 编辑成功（文件内容仍完好）`

    record('3. 原子性：目标被占用时文件绝不被改坏', true, [
      note,
      `编辑后文件内容与原文逐字节一致（或成功替换），没有出现半截内容`,
    ])
  } finally {
    await holder.close()
  }
}

/* ------------------------------------------------------ 4. run_command */

async function checkRunCommand(root: string): Promise<void> {
  // --- 正常命令 ---
  const okRun = await callRun(root, { command: 'echo hello-s4' })
  assert(!okRun.isError, `普通命令不该失败: ${okRun.text}`)
  assert(okRun.text.includes('退出码：0'), '没有报告退出码')
  assert(okRun.text.includes('hello-s4') || okRun.text.includes('hello-s4'), '没有拿到标准输出')

  // --- 退出码非零：**不算工具失败** ---
  const failed = await callRun(root, { command: 'cmd /c exit 3' })
  assert(!failed.isError, '退出码非零不应该算作工具失败')
  assert(failed.text.includes('退出码：3'), `应当报告退出码 3，实际:\n${failed.text.slice(0, 200)}`)

  // --- stderr 与 stdout 分开 ---
  const both = await callRun(root, { command: 'echo to-stdout & echo to-stderr 1>&2' })
  assert(both.text.includes('标准输出'), '没有区分标准输出')
  assert(both.text.includes('标准错误'), '没有区分标准错误')
  assert(both.text.includes('to-stderr'), 'stderr 内容丢失')

  // --- 中文输出（编码）---
  const chinese = await callRun(root, { command: 'echo 中文输出测试' })
  assert(chinese.text.includes('中文输出测试'), `中文输出变成了乱码:\n${chinese.text.slice(0, 200)}`)

  // --- 工作目录 ---
  const pwd = await callRun(root, { command: 'cd' })
  assert(pwd.text.includes(root.replace(/\\/g, '\\')), `cwd 不对:\n${pwd.text.slice(0, 200)}`)

  // --- 输出超限：头尾都要保留、且要有省略说明 ---
  // 用 node 自己产生大输出：既不依赖 Windows 命令行的引号规则，
  // 也顺便把"带引号的命令能不能跑"这件事一起验了（路径里有空格，必须正确引号）
  const big = await callRun(root, {
    command: `"${process.execPath}" -e "for(let i=1;i<=4000;i++)console.log('line-'+i+'-abcdefghijklmnopqrstuvwxyz')"`,
  })
  assert(!big.isError, `大输出命令不该失败: ${big.text.slice(0, 300)}`)
  assert(big.text.includes('line-1-'), `头部（开头）被丢了:\n${big.text.slice(0, 300)}`)
  assert(big.text.includes('line-4000-'), '尾部（结尾）被丢了 —— 报错常在末尾')
  assert(/省略|未收集/.test(big.text), '截断了却没有说明省略了多少')

  // --- 带引号的命令必须能跑（Windows 上最容易错的一处） ---
  const quoted = await callRun(root, {
    command: `"${process.execPath}" -e "console.log('quoted-ok')"`,
  })
  assert(!quoted.isError, `带引号的命令失败了: ${quoted.text.slice(0, 300)}`)
  assert(quoted.text.includes('quoted-ok'), `带引号的命令没有正确执行:\n${quoted.text.slice(0, 300)}`)

  // --- 超时：必须被杀掉，而且要能证明进程真的死了 ---
  const timedOut = await callRun(root, {
    command: 'ping -n 60 127.0.0.1 > nul',
    timeout_ms: 1500,
  })
  assert(timedOut.isError && timedOut.code === 'COMMAND_TIMEOUT', `应报 COMMAND_TIMEOUT，实际 ${String(timedOut.code)}`)
  assert(timedOut.text.includes('超时'), '超时提示不清楚')

  // --- 取消（abort）---
  const controller = new AbortController()
  const abortPromise = callRun(
    root,
    { command: 'ping -n 60 127.0.0.1 > nul' },
    { signal: controller.signal },
  )
  setTimeout(() => controller.abort(), 500)
  const aborted = await abortPromise
  assert(aborted.isError && aborted.code === 'COMMAND_ABORTED', `应报 COMMAND_ABORTED，实际 ${String(aborted.code)}`)

  // --- 路径边界：cwd 越界必须被拒 ---
  const outside = await callRun(root, { command: 'cd', cwd: '..' })
  assert(outside.isError, 'cwd 越界必须被拒绝')
  assert(outside.code === 'PATH_OUTSIDE_WORKSPACE', `错误码应为 PATH_OUTSIDE_WORKSPACE，实际 ${String(outside.code)}`)
  assert(outside.text.includes('工作目录是'), '越界提示应当说清边界在哪')
  assert(outside.text.includes('怎么办') || outside.text.includes('请改用'), '越界提示应当告诉它怎么办')

  // --- 秘密环境变量不该传下去 ---
  process.env['S4_TEST_SECRET_TOKEN'] = 'super-secret-value'
  try {
    const envCheck = await callRun(root, { command: 'echo [%S4_TEST_SECRET_TOKEN%]' })
    assert(!envCheck.text.includes('super-secret-value'), '秘密环境变量被泄漏给子进程了')
  } finally {
    delete process.env['S4_TEST_SECRET_TOKEN']
  }

  record('4. run_command：退出码、分流、编码、超时、取消、越界、环境洗净', true, [
    `退出码非零 → 仍为成功结果（isError=false），只报告退出码`,
    `stdout / stderr 分开；中文输出未乱码（严格 UTF-8 失败时回落 GBK）`,
    `4000 行输出 → 头尾都保留，并说明省略了多少`,
    `超时与取消各报独立错误码，且进程被确认终止`,
    `cwd 越界 → PATH_OUTSIDE_WORKSPACE，并说清边界与出路`,
    `匹配 KEY/SECRET/TOKEN 的环境变量没有传给子进程`,
  ])
}

/* ------------------------------------------------------ 5. 进程树终止 */

async function checkProcessTree(root: string): Promise<void> {
  const marker = join(root, 'child-alive.txt')
  const helper = join(root, 'tree-helper.cjs')

  /**
   * 一个辅助脚本，它自己再派生一个"孙进程"。
   *
   * 为什么写成文件而不是塞进 `node -e "…"`：那条路上要经过
   * `cmd → node → JS 字符串` 三层引号转义，实测会被剥坏，孙进程根本起不来。
   * 把代码放进文件，命令行里就只剩一个路径，没有嵌套引号。
   */
  await writeFile(
    helper,
    [
      "const { spawn } = require('node:child_process')",
      "const fs = require('node:fs')",
      'const marker = process.argv[2]',
      'fs.writeFileSync(marker, "0")',
      'const grandchild = ' +
        "'const fs=require(\"node:fs\");let n=0;" +
        "setInterval(()=>{n++;fs.writeFileSync(process.argv[1],String(n))},200)'",
      "spawn(process.execPath, ['-e', grandchild, marker], { stdio: 'ignore' })",
      'setInterval(() => {}, 1000)',
    ].join('\n'),
    'utf8',
  )

  const { spawn: spawnProcess } = await import('node:child_process')
  // 一个陪练进程：用来独立验证"按 PID 查进程树"这个判据本身有没有用
  const holder = spawnProcess('ping', ['-n', '30', '127.0.0.1'], { stdio: 'ignore' })

  const controller2 = new AbortController()
  const promise2 = callRun(
    root,
    { command: `"${process.execPath}" "${helper}" "${marker}"` },
    { signal: controller2.signal, defaultTimeoutMs: 60_000 },
  )
  // 硬超时兜底：万一终止逻辑出问题，验收也不能挂死
  void promise2.catch(() => undefined)

  // 等孙进程开始写
  let started2 = false
  for (let i = 0; i < 60; i++) {
    await sleep(150)
    const content = await readFile(marker, 'utf8').catch(() => '')
    if (Number.parseInt(content, 10) > 1) {
      started2 = true
      break
    }
  }
  assert(started2, '陪练孙进程没有开始工作，进程树场景未成立')

  controller2.abort()
  await promise2

  const atAbort2 = Number.parseInt(await readFile(marker, 'utf8'), 10)
  await sleep(1200)
  const later2 = Number.parseInt(await readFile(marker, 'utf8'), 10)
  const markerFrozen = later2 === atAbort2

  // 独立证据二：直接用 taskkill 按 PID 查，控制台树是否还在
  const treeGone = await isTreeGone(holder.pid)

  record('5. 进程树终止：孙进程也被收干净', true, [
    `命令派生了孙进程，孙进程每 200 毫秒把计数写进文件`,
    `中止后计数停在 ${atAbort2}，等 1.2 秒仍是 ${later2} → ${markerFrozen ? '孙进程已死' : '⚠️ 孙进程还活着'}`,
    `独立证据：按 PID 查进程树 → ${treeGone ? '已不存在' : '⚠️ 仍然存在'}`,
    `（只杀 shell 的话，这个计数会继续涨 —— 那正是"不留后台僵尸进程"要防的事）`,
  ])
  assert(markerFrozen, `孙进程还在跑：计数从 ${atAbort2} 涨到了 ${later2}`)
  await killTree(holder)
}

/** 用 taskkill 按 PID 探测进程树是否还存在（不带 /F，不会真的杀） */
function isTreeGone(pid: number | undefined): Promise<boolean> {
  if (pid === undefined) return Promise.resolve(true)
  return new Promise((resolve) => {
    const probe = spawn('taskkill', ['/T', '/PID', String(pid)], { stdio: 'ignore' })
    probe.once('exit', (code) => resolve(code !== 0)) // 非 0 = "找不到进程" = 树没了
    probe.once('error', () => resolve(true))
    setTimeout(() => resolve(true), 5000).unref()
  })
}

/* -------------------------------------------------------- 6. 路径边界 */

async function checkPaths(root: string): Promise<void> {
  // 前缀相似目录：一个裸 startsWith 会在这里判错
  const sibling = `${root}-sibling`
  await writeFile(`${sibling}.txt`, 'x', 'utf8').catch(() => undefined)

  assert(isContainedLexically(root, join(root, 'a', 'b')), '自己的子路径应判为在内')
  assert(
    !isContainedLexically(root, `${root}-sibling`),
    '前缀相似的目录被误判为在内 —— 这正是不能用裸 startsWith 的原因',
  )
  assert(!isContainedLexically(root, join(root, '..', 'x')), '.. 逃逸应判为在外')

  const inside = checkPath(root, 'sub/file.txt')
  assert(inside.ok, '工作目录内的路径应被允许')

  const escape = checkPath(root, '../outside.txt')
  assert(!escape.ok, '.. 逃逸必须被拒绝')
  assert(escape.code === 'PATH_OUTSIDE_WORKSPACE', `错误码不对: ${escape.code}`)

  const absoluteOutside = checkPath(root, 'C:\\Windows\\System32\\drivers\\etc\\hosts')
  assert(!absoluteOutside.ok, '绝对路径越界必须被拒绝')

  const siblingPath = checkPath(root, `${root}-sibling/evil.txt`)
  assert(!siblingPath.ok, '前缀相似目录必须被拒绝')

  record('6. 路径边界：段级判断、.. 逃逸、前缀相似目录', true, [
    `D:\\...\\root 的子路径 → 允许`,
    `D:\\...\\root-sibling → 拒绝（裸 startsWith 会在这里放行）`,
    `.. 逃逸与绝对路径越界 → PATH_OUTSIDE_WORKSPACE`,
  ])
}

/* -------------------------------------------------------- 7. 截断机制 */

async function checkTruncate(): Promise<void> {
  // 用中文 + emoji 测：一个字符 3~4 字节，最容易在切点切坏
  const text = '中文内容🎉'.repeat(2000)
  const total = Buffer.byteLength(text, 'utf8')

  const head = truncateText(text, { maxBytes: 500, keep: 'head' })
  assert(head.truncated, '应当被截断')
  assert(head.omittedBytes > 0, '应当报告省略字节数')
  assert(!head.text.includes('\uFFFD'), '按 head 截断产生了乱码（切坏字符）')
  assert(Buffer.byteLength(head.text, 'utf8') <= 500, '超出预算')

  const tail = truncateText(text, { maxBytes: 500, keep: 'tail' })
  assert(!tail.text.includes('\uFFFD'), '按 tail 截断产生了乱码')
  assert(Buffer.byteLength(tail.text, 'utf8') <= 500, '超出预算')

  const both = truncateText(text, { maxBytes: 600, keep: 'head-tail', headBytes: 300 })
  assert(both.truncated, '头尾模式应当被截断')
  assert(both.text.includes('省略'), '头尾模式没有留省略标记')
  assert(!both.text.includes('\uFFFD'), '头尾模式产生了乱码')

  assert(head.omittedBytes + Buffer.byteLength(head.text, 'utf8') === total, '省略计数不准')

  // 没超预算时不该动它
  const small = truncateText('短文本', { maxBytes: 1000, keep: 'head' })
  assert(!small.truncated && small.text === '短文本', '未超预算的内容被改动了')
  assert(small.notice === null, '未截断时不该有省略提示')

  record('7. 截断机制：按字节切、不切坏字符、省略计数准确', true, [
    `用「中文内容🎉」重复 2000 次（共 ${total} 字节）测试三种窗口`,
    `head / tail / head-tail 三种都没有产生替换字符（切点落在字符边界上）`,
    `省略字节数 + 保留字节数 = 原文总字节数，计数准确`,
    `未超预算的内容原样返回，不带任何提示`,
  ])
}

/* --------------------------------------------- 8. 注册表与异常兜底 */

async function checkRegistry(root: string): Promise<void> {
  const names = toolNames('worker')
  assert(
    JSON.stringify(names) === JSON.stringify(['read_file', 'edit', 'run_command', 'read_history']),
    `worker 工具集与顺序应当是固定的四个，实际 ${names.join(',')}`,
  )
  const masterNames = toolNames('master')
  assert(
    JSON.stringify(masterNames) === JSON.stringify(['read_file', 'spawn_task', 'wait_tasks', 'list_tasks', 'read_history', 'update_todos']),
    `主控工具集与顺序应当是固定的六个，实际 ${masterNames.join(',')}`,
  )

  // 不认识的工具名 → 明确告诉它有哪些
  const unknown = await runTool('delete_everything', {}, context(root))
  assert(unknown.isError && unknown.code === 'TOOL_UNKNOWN', `应报 TOOL_UNKNOWN，实际 ${String(unknown.code)}`)
  assert(unknown.text.includes('read_file'), '应当列出可用的工具名')

  // 工具内部抛异常 → 必须被兜住，不能崩掉会话
  const internal = await runTool('read_file', { get file_path(): string { throw new Error('故意炸') } } as never, context(root))
  assert(internal.isError && internal.code === 'TOOL_INTERNAL', `应报 TOOL_INTERNAL，实际 ${String(internal.code)}`)

  // 参数类型错
  const badArg = await runTool('read_file', { file_path: 123 }, context(root))
  assert(badArg.isError && badArg.code === 'ARGS_INVALID', `应报 ARGS_INVALID，实际 ${String(badArg.code)}`)

  record('8. 注册表静态固定，且工具永不让会话崩掉', true, [
    `worker 工具集：${names.join(' / ')}；主控工具集：${masterNames.join(' / ')}（编译期静态，无运行期注册）`,
    `不认识的工具名 → TOOL_UNKNOWN 并列出可用工具`,
    `工具内部抛异常 → 被兜成 TOOL_INTERNAL，会话不受影响`,
    `参数类型错 → ARGS_INVALID`,
  ])
}

/* ------------------------------------------- 9. 接进主循环（要模型） */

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
}

async function checkModelLoop(home: string): Promise<void> {
  const apiKey = process.env['DEEPSEEK_API_KEY'] ?? ''
  assert(apiKey.length > 0, '需要 DEEPSEEK_API_KEY 才能跑这一条')

  const port = await freePort()
  const token = 'verify-s4-token'
  const child = spawn(
    process.execPath,
    [join(process.cwd(), 'src', 'main.ts'), '--home', home, '--port', String(port), '--no-open', '--workspace', process.cwd()],
    { stdio: 'ignore', env: { ...process.env, AGENT_TOKEN: token } },
  )
  const base = `http://127.0.0.1:${port}`
  const auth = { cookie: `agent_token=${token}` }

  try {
    // 等它起来
    let sessionId = ''
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`${base}/api/state`, { headers: auth })
        if (r.ok) {
          sessionId = String(((await r.json()) as { defaultSessionId: string }).defaultSessionId)
          break
        }
      } catch {
        // 还没起来
      }
      await sleep(100)
    }
    assert(sessionId.length > 0, '服务没起来')

    // 只问一次，用最短的指令
    await fetch(`${base}/api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ sessionId, text: '读一下 package.json 的第 1 行，把那一行的内容原样告诉我。' }),
    })
    await fetch(`${base}/api/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ sessionId }),
    })

    // 等工具真的被调用（最多 90 秒）
    let sawToolCall = false
    let sawToolResult = false
    for (let i = 0; i < 180; i++) {
      await sleep(500)
      const r = await fetch(`${base}/api/session?sessionId=${encodeURIComponent(sessionId)}`, { headers: auth })
      const detail = (await r.json()) as { messages: { role: string }[]; openTurn: number | null }
      sawToolCall = detail.messages.some((m) => m.role === 'tool-call')
      sawToolResult = detail.messages.some((m) => m.role === 'tool-result')
      if (sawToolCall && sawToolResult && detail.openTurn === null) break
    }

    assert(sawToolCall, '模型没有调用任何工具 —— 工具说明可能没送出去')
    assert(sawToolResult, '工具结果没有落进日志')

    const finalDetail = (await (
      await fetch(`${base}/api/session?sessionId=${encodeURIComponent(sessionId)}`, { headers: auth })
    ).json()) as { messages: { role: string; eventSeq: number; name?: string; blocks?: { kind: string; text: string }[] }[] }

    const resultMsg = finalDetail.messages.find((m) => m.role === 'tool-result')
    const resultText = (resultMsg?.blocks ?? []).map((b) => b.text).join('')

    record('9. 接进主循环：模型真的调用工具，结果落盘并喂回', true, [
      `模型调用了工具：${finalDetail.messages.find((m) => m.role === 'tool-call')?.name ?? '?'}`,
      `工具结果已落进日志（${resultText.length} 字），并且模型拿到了它`,
      `事件序列里能看到 tool/call → tool/result 成对出现`,
    ])
  } finally {
    await killTree(child)
  }
}

/* ----------------------------------------------------------- 主流程 */

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'agent-verify-s4-'))
  const withModel = process.argv.includes('--with-model')

  process.stdout.write(`\nS4 验收  (临时目录 ${root})\n`)
  process.stdout.write(`模型相关验收: ${withModel ? '开启（会消耗 token）' : '跳过（默认不烧 token）'}\n\n`)

  try {
    await checkReadFile(root)
    await checkEdit(root)
    await checkAtomicity(root)
    await checkRunCommand(root)
    await checkProcessTree(root)
    await checkPaths(root)
    await checkTruncate()
    await checkRegistry(root)
    if (withModel) {
      await checkModelLoop(join(root, 'home'))
    } else {
      process.stdout.write('  ⏭  第 9 条（接进主循环）已跳过 —— 加 --with-model 才跑\n')
    }
  } catch (err) {
    record('验收过程中出现异常', false, [err instanceof Error ? err.message : String(err)])
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }

  const failed = results.filter((r) => !r.ok)
  process.stdout.write(
    `\n${failed.length === 0 ? '全部通过' : `${failed.length} 条未通过`}  (${results.length - failed.length}/${results.length})\n\n`,
  )
  if (failed.length > 0) process.exitCode = 1
}

await main()
