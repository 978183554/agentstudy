/**
 * 目录浏览（M1）：列会话工作区里的一个目录。
 *
 * 路径边界与工具层共用 `checkPath` —— 浏览器不能成为绕过沙箱的另一条路。
 * 返回给界面的是纯数据；界面不推导任何权限。
 */

import { readdir } from 'node:fs/promises'
import { checkPath } from '../tools/paths.ts'

const MAX_ENTRIES = 500

export interface FsEntry {
  readonly name: string
  readonly type: 'dir' | 'file'
}

export interface FsListResult {
  readonly path: string
  readonly absolute: string
  readonly entries: readonly FsEntry[]
  readonly truncated: boolean
}

export type FsListOutcome =
  | { readonly ok: true; readonly value: FsListResult }
  | { readonly ok: false; readonly code: string; readonly message: string }

export async function listWorkspaceDirectory(
  workspace: string,
  requested: string,
): Promise<FsListOutcome> {
  const target = requested.trim().length === 0 ? '.' : requested
  const checked = checkPath(workspace, target)
  if (!checked.ok) return { ok: false, code: checked.code, message: checked.text }

  let entries
  try {
    entries = await readdir(checked.path, { withFileTypes: true })
  } catch (err) {
    return {
      ok: false,
      code: 'FS_LIST_FAILED',
      message: `读不了这个目录：${err instanceof Error ? err.message : String(err)}`,
    }
  }

  const items = entries
    .map((entry) => ({
      name: entry.name,
      type: entry.isDirectory() ? ('dir' as const) : ('file' as const),
    }))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    .slice(0, MAX_ENTRIES)

  return {
    ok: true,
    value: {
      path: checked.display,
      absolute: checked.path,
      entries: items,
      truncated: entries.length > MAX_ENTRIES,
    },
  }
}
