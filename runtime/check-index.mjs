/**
 * check-index.mjs —— 「编号只在一处登记」的机器守卫。
 *
 * 背景：示例目录名带 `C01` / `D01` 前缀，但编号的**唯一事实来源**是 `INDEX.md`。
 * 改名、加示例、抄旧编号都很容易让两者漂移，而漂移之后文档里的「见 D05」会指错地方。
 * 本脚本把四件事变成可执行判据：
 *
 *   1. examples/ 下每个目录名都形如 `[CD]NN-…`，编号不重复；
 *   2. 每个目录在 INDEX.md 的「现行编号」表里恰好一行，且路径对得上；
 *   3. INDEX.md 的每一行都指向真实存在的目录；
 *   4. 每个示例的 README 首行是 `# <编号> · …`，且含「本篇不覆盖」一节。
 *
 * 用法：node runtime/check-index.mjs（结尾打印 `CHECK_INDEX_OK entries=N`）
 *
 * @module dsh-lab/runtime/check-index
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { PROJECT_ROOT } from './lib/runtimes.mjs'

const EXAMPLES_ROOT = join(PROJECT_ROOT, 'examples')
const INDEX_PATH = join(PROJECT_ROOT, 'INDEX.md')
const NAME_PATTERN = /^([CD])(\d{2})-([a-z0-9-]+)$/
const TITLE_PATTERN = /^#\s+([CD]\d{2})\s+·/

const problems = []

/** 读出 examples/ 下带 package.json 的目录。 */
function exampleDirs() {
  return readdirSync(EXAMPLES_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(EXAMPLES_ROOT, entry.name, 'package.json')))
    .map((entry) => entry.name)
    .sort()
}

/** 解析 INDEX.md 的现行编号表：`| C01 | [dir](examples/dir/README.md) | …`。 */
function indexRows() {
  const text = readFileSync(INDEX_PATH, 'utf8')
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\|\s*([CD]\d{2})\s*\|\s*\[([^\]]+)\]\(([^)]+)\)[^|]*\|/)
    if (!match) continue
    rows.push({ label: match[1], name: match[2], path: match[3] })
  }
  return rows
}

function main() {
  const dirs = exampleDirs()
  const seen = new Map()

  // 1. 目录名格式与编号唯一性
  for (const dir of dirs) {
    const match = dir.match(NAME_PATTERN)
    if (!match) {
      problems.push(`目录名不合规（应为 [CD]NN-语义名）：${dir}`)
      continue
    }
    const label = `${match[1]}${match[2]}`
    if (seen.has(label)) problems.push(`编号重复：${label} 同时用于 ${seen.get(label)} 与 ${dir}`)
    seen.set(label, dir)
  }

  // 2/3. 目录 ↔ INDEX 双向一致
  const rows = indexRows()
  if (rows.length === 0) problems.push('INDEX.md 里没有解析到任何现行编号行')
  const rowByLabel = new Map()
  for (const row of rows) {
    const label = row.label
    if (rowByLabel.has(label)) problems.push(`INDEX.md 编号重复：${label}`)
    rowByLabel.set(label, row)
    if (!dirs.includes(row.name)) {
      problems.push(`INDEX.md 指向不存在的目录：${label} → ${row.name}`)
      continue
    }
    if (row.path !== `examples/${row.name}/README.md`) {
      problems.push(`INDEX.md 路径与目录不一致：${label} → ${row.path}`)
    }
    if (!row.name.startsWith(`${label}-`)) {
      problems.push(`INDEX.md 编号与目录前缀不一致：${label} vs ${row.name}`)
    }
  }
  for (const dir of dirs) {
    const label = dir.slice(0, 3)
    if (!rowByLabel.has(label)) problems.push(`目录未在 INDEX.md 登记：${dir}`)
  }

  // 4. README 标题与「本篇不覆盖」
  for (const dir of dirs) {
    const readme = join(EXAMPLES_ROOT, dir, 'README.md')
    if (!existsSync(readme)) {
      problems.push(`缺少 README：${dir}`)
      continue
    }
    const text = readFileSync(readme, 'utf8')
    const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? ''
    const title = firstLine.match(TITLE_PATTERN)
    if (!title) {
      problems.push(`README 首行应为「# <编号> · 标题」：${dir} → ${firstLine.slice(0, 60)}`)
    } else if (title[1] !== dir.slice(0, 3)) {
      problems.push(`README 编号与目录不一致：${dir} → ${title[1]}`)
    }
    if (!text.includes('本篇不覆盖')) problems.push(`README 缺「本篇不覆盖」一节：${dir}`)
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    console.error(`CHECK_INDEX_FAILED problems=${problems.length}`)
    process.exitCode = 1
    return
  }
  console.log(`CHECK_INDEX_OK entries=${dirs.length} index=${relative(PROJECT_ROOT, INDEX_PATH)}`)
}

main()
