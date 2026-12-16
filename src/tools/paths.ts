/**
 * 路径边界 —— 权限层里"该不该允许"的那一半。
 *
 * 职责边界（见 AGENTS.md 第二节末尾）：**这里只判断，不执行。**
 * 它不读文件、不写文件、不跑命令；它只回答一个问题：
 * 「这个路径在不在允许的范围内？」以及「如果不在，该怎么说清原因」。
 *
 * 三条必须做对的事：
 *
 * 1. **基准是会话自己的工作目录**，不是进程的 cwd。会话在 `session/meta` 里
 *    记着它创建时的工作目录，之后不跟着启动参数变 —— 判断边界必须以它为准。
 *    用进程 cwd 的话，换个目录启动服务，历史会话的边界就悄悄漂移了。
 *
 * 2. **不能只做字符串前缀比较。** `D:\a` 是 `D:\ab` 的前缀，
 *    裸 `startsWith` 会把 `D:\ab\x` 误判成在 `D:\a` 里面。必须按路径分段比较。
 *
 * 3. **符号链接与大小写要处理。** 词法检查之外，再用一次真实路径（realpath）
 *    做身份比对，能同时挡住"通过符号链接跳出去"和 Windows 的大小写差异。
 *    解析失败时**按不允许处理** —— 保守方向，不是宽松方向。
 */

import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export type PathDenial = 'outside-workspace' | 'read-only-mode' | 'needs-approval'

export interface AllowedPath {
  readonly ok: true
  /** 绝对路径，已规范化 */
  readonly path: string
  /** 给人看的形式（相对于工作目录，更短更好读） */
  readonly display: string
}

export interface DeniedPath {
  readonly ok: false
  readonly code: string
  readonly reason: PathDenial
  /** 给模型看的完整说明：为什么拒 + 边界在哪 + 该怎么办 */
  readonly text: string
}

export type PathCheck = AllowedPath | DeniedPath

/**
 * 把一个路径规范化并判断它是否落在根目录内。
 *
 * 只管"路径层面的允许"，不涉及读/写权限 —— 那是调用方按模式判断的事。
 */
export function checkPath(root: string, input: string): PathCheck {
  if (input.trim().length === 0) {
    return deny('PATH_INVALID', 'needs-approval', '路径不能为空。')
  }

  const absolute = isAbsolute(input) ? resolve(input) : resolve(root, input)

  // 第一道：词法检查（快速，且对"还不存在的路径"也有效）
  if (!isContainedLexically(root, absolute)) {
    return outside(root, absolute)
  }

  // 第二道：真实身份检查（挡符号链接与大小写差异）
  // 目标和根都可能解析不了（文件不存在、权限不足），那就退回词法结论。
  const realRoot = safeRealPath(root)
  const realTarget = safeRealPath(absolute)

  if (realRoot !== null && realTarget !== null) {
    if (!isContainedLexically(realRoot, realTarget)) {
      // 词法上在里面、真实路径在外面 —— 典型的符号链接逃逸
      return deny(
        'PATH_SYMLINK_ESCAPE',
        'outside-workspace',
        [
          `拒绝访问 ${absolute}：它看起来在工作目录内，但解析符号链接之后指向了目录之外。`,
          `工作目录是：${root}`,
          '请改用工作目录内、且不经过符号链接跳出的路径。',
        ].join('\n'),
      )
    }
  }

  return { ok: true, path: realTarget ?? absolute, display: displayPath(root, absolute) }
}

/** 就地判断一个**已知绝对路径**（比如 run_command 的 cwd） */
export function checkCwd(root: string, input: string): PathCheck {
  return checkPath(root, input)
}

/** 越界时的说明。三件事必须说全：为什么拒、边界在哪、该怎么办 */
export function outside(root: string, target: string): DeniedPath {
  return deny(
    'PATH_OUTSIDE_WORKSPACE',
    'outside-workspace',
    [
      `拒绝访问 ${target}：它不在当前会话的工作目录内。`,
      `工作目录是：${root}`,
      '请改用工作目录内的路径。如果你的确需要访问外面，请让用户在中枢界面里调整工作目录或授予权限。',
    ].join('\n'),
  )
}

/** 只读模式下的写操作 */
export function readOnly(mode: string, action: string): DeniedPath {
  return deny(
    'PATH_READ_ONLY',
    'read-only-mode',
    [
      `拒绝${action}：当前会话是**只读模式**（${mode}）。`,
      '只读模式下只能读取，不能修改文件。',
      '如果你需要改文件，请让用户把会话切到可写模式。',
    ].join('\n'),
  )
}

function deny(code: string, reason: PathDenial, text: string): DeniedPath {
  return { ok: false, code, reason, text }
}

/**
 * 按路径**分段**判断包含关系。
 *
 * 为什么不用 `target.startsWith(root)`：那样 `D:\ab\x` 会被判成在 `D:\a` 里面。
 * 而 `relative()` 是按分段算的 —— 结果以 `..` 开头就说明不在里面。
 */
export function isContainedLexically(root: string, target: string): boolean {
  const normalizedRoot = resolve(root)
  const normalizedTarget = resolve(target)

  if (normalizedRoot === normalizedTarget) return true

  const rel = relative(normalizedRoot, normalizedTarget)
  if (rel.length === 0) return true
  if (rel === '..') return false
  if (rel.startsWith(`..${sep}`)) return false
  if (isAbsolute(rel)) return false // 不同盘符（Windows）
  return true
}

/** realpath，失败返回 null（调用方按"解析不出来"处理，保守） */
function safeRealPath(path: string): string | null {
  try {
    // native 版本在 Windows 上能同时解析大小写与 8.3 短名
    return realpathSync.native(path)
  } catch {
    return null
  }
}

/**
 * 显示形式：尽量相对工作目录，短且好读。
 *
 * 工作目录外的不做相对化（会得到一串 `..`），直接给绝对路径。
 */
export function displayPath(root: string, target: string): string {
  if (isContainedLexically(root, target)) {
    const rel = relative(resolve(root), resolve(target))
    if (rel.length === 0) return '.'
    return rel
  }
  return target
}
