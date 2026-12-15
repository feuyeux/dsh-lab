/**
 * plugin-inventory.ts —— 把 `pluginInventory` 服务的快照补上**版本号**并压成可打印的行。
 *
 * `@deepseek-ai/dsh-host-plugin-inventory` 的 `PluginInventoryGateway.list()` 给的是
 * Loader 的**运行态投影**：每个非 group 行的 entryId、模块名、是否启用、根 fiber 的
 * 阶段（pending / loading / active / failed / unloading / null），以及可选的显示元数据。
 * 它故意不读包版本——那是「装了什么」，不是「跑着什么」。
 *
 * 本文件补的正是「装了什么」这一半：按模块名解析**已安装** package.json 的 version，
 * 与运行态拼成一行 `name@version phase`。两半合起来才是「已安装的 dsh 包与其版本」。
 *
 * 版本解析不依赖 `require.resolve` 的单一入口形状：先试 `<name>/package.json`
 * （dsh 包都导出了这个子路径），失败再解析入口文件并向上找最近的 package.json——
 * 子路径插件（`@deepseek-ai/dsh-tool-cordis/host`）与没有 package.json 导出的包
 * 都能落到同一个答案。
 *
 * 出题意图：把「运行态」与「装了什么」这两半合成一行可打印的快照，让学习者看到
 *   inventory 服务只负责前者，版本得自己按模块名去已安装清单里找。
 * 知识点锚点：[K11]（编号见 README「0 知识点清单」）
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { PluginInventoryEntry, PluginInventorySnapshot } from '@deepseek-ai/dsh-host-plugin-inventory'

const require = createRequire(import.meta.url)

/** 从任意 package.json 路径读 version；读不到返回 undefined。 */
function versionAt(manifestPath: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析一个已安装 npm 包的版本。
 * @param moduleName - npm 包名（`@deepseek-ai/dsh-session`）或带子路径的插件名。
 * @returns 版本字符串；模块不可解析或清单里没有 version 时返回 undefined。
 */
export function installedVersion(moduleName: string): string | undefined {
  // [K11] 版本解析两条路：先试 <name>/package.json（dsh 包都导出了这个子路径），
  // 失败再从入口文件向上找最近的清单——子路径插件（dsh-tool-cordis/host）也能解析。
  try {
    return versionAt(require.resolve(`${moduleName}/package.json`))
  } catch {
    // 该包没有导出 package.json：从入口文件向上找最近的清单。
  }
  let entry: string
  try {
    entry = require.resolve(moduleName)
  } catch {
    return undefined
  }
  let dir = dirname(entry)
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(dir, 'package.json')
    if (existsSync(candidate)) {
      const version = versionAt(candidate)
      if (version !== undefined) return version
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** 一行「已安装 + 运行态」的投影。 */
export interface InventoryRow {
  /** Loader 条目的模块名（精确 specifier）。 */
  readonly moduleName: string
  /** 已安装版本；解析不到时为 `'?'`（而不是假装 0.0.0）。 */
  readonly version: string
  /** 根 fiber 的阶段；null = 没有活的根 fiber。 */
  readonly phase: string
  /** 是否启用（含被禁用的祖先 group 影响）。 */
  readonly enabled: boolean
}

/**
 * 把快照投影成行（保持 Loader 顺序，不排序）。
 * @param snapshot - `pluginInventory.list()` 的返回值。
 * @returns 每行带模块名的已安装版本。
 */
export function toInventoryRows(snapshot: PluginInventorySnapshot): InventoryRow[] {
  return snapshot.entries.map((entry: PluginInventoryEntry) => ({
    moduleName: entry.moduleName,
    version: installedVersion(entry.moduleName) ?? '?',
    phase: entry.fiberPhase ?? 'null',
    enabled: entry.enabled,
  }))
}

/** 一行的打印形态：`@deepseek-ai/dsh-agent@0.3.0-rc.2 active`。 */
export function formatInventoryRow(row: InventoryRow): string {
  return `${row.moduleName}@${row.version} ${row.phase}${row.enabled ? '' : ' (disabled)'}`
}

/** 按阶段计数（`Map` 保序，便于稳定打印）。 */
export function countByPhase(rows: readonly InventoryRow[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.phase, (counts.get(row.phase) ?? 0) + 1)
  return counts
}
