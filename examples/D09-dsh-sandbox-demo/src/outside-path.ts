/**
 * outside-path.ts —— 为 S1 的越界写自证挑一个真正在允许写入范围之外的目标。
 *
 * workspace-write 不只允许 workspaceRoot，还允许 `/tmp` 与 `os.tmpdir()`（见
 * `dsh-sandbox/src/roots.ts` 的 `writableRoots()`）。因此「工作区上一级」并不总是
 * 越界：工作区放在临时目录下时，上一级仍在临时区里。这里从 workspaceRoot 的父目录
 * 逐级向上找第一个同时满足以下条件的目录：
 *   1. 目标文件不在 workspaceRoot、/tmp、os.tmpdir() 之内；
 *   2. 当前用户对该目录有写权限（否则沙箱失效时也只能得到 OS 权限错误，测不出边界）。
 * 常见工作区会直接命中「工作区的上一级」；极端情况（工作区在文件系统根、上级全是
 * 临时区且不可写）会抛出明确错误，而不是做一次假的越界测试。
 *
 * @module dsh-sandbox-demo/outside-path
 */
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** 物理路径优先；不存在或不可读时退回字面路径。 */
function canonical(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/** child 是否等于 root 或位于 root 之下（按路径分量比较，不做字符串前缀匹配）。 */
function isWithin(root: string, child: string): boolean {
  const rel = relative(root, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 找一条越界写目标路径。
 * @param workspaceRoot - 会话的工作区根（workspace-write 的可写根）。
 * @param filename - 目标文件名（调用方保证唯一，例如带时间戳）。
 * @returns 目标绝对路径；它位于 workspaceRoot、/tmp、os.tmpdir() 三者之外。
 * @throws {Error} 找不到同时满足「越界」与「当前用户可写」的目录时。
 */
export function findOutsideWriteTarget(workspaceRoot: string, filename: string): string {
  const workspace = canonical(workspaceRoot)
  const protectedRoots = [...new Set([workspace, canonical('/tmp'), canonical(tmpdir())])]
  const candidates: string[] = []
  for (let dir = dirname(workspace); ; dir = dirname(dir)) {
    candidates.push(dir)
    if (dirname(dir) === dir) break
  }
  // POSIX 上 /var/tmp 通常对用户可写且不在 writableRoots 里；作为临时目录内工作区的兜底。
  if (process.platform !== 'win32') candidates.push('/var/tmp')

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    let physical: string
    try {
      physical = canonical(candidate)
      if (!statSync(physical).isDirectory()) continue
      accessSync(physical, constants.W_OK)
    } catch {
      continue
    }
    const target = join(physical, filename)
    if (protectedRoots.some(root => isWithin(root, target))) continue
    return target
  }
  throw new Error(
    `找不到安全的越界写目标：工作区 ${JSON.stringify(workspaceRoot)} 的上级都落在 /tmp、os.tmpdir() 等可写临时区内，`
    + '或当前用户无权写入候选目录。请从普通工程目录运行本示例，而不是在临时目录或文件系统根下运行。',
  )
}
