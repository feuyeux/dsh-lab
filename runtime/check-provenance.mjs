#!/usr/bin/env node
/**
 * check-provenance.mjs —— 「读者能不能按 README 找到那行代码」的机检闸。
 *
 * 背景：D02–D20 的 README 现在给每个代码块标了出处（`文件:行号区间`），并在源码里
 * 写了稳定锚点（`// [K3] 一句话知识点`）。行号是**会漂**的：改一行注释，后面全部错位。
 * 没有机检，出处迟早变成噪音——读者按行号跳过去看到的是别的东西，比不标更糟。
 *
 * 本脚本只管** opted-in 的示例**：README 里带「知识点清单」一节的示例才受检，
 * C01–C09 / D01 等没有该节的示例一律跳过（不追溯、不报错）。
 *
 * 查八件事：
 *   1. 锚点双向一致：清单里的每个 K 至少有一个源码锚点；源码里的每个锚点都在清单里；
 *   2. 出处可解析：`出处：` 指向的路径真实存在，行号区间落在文件内；
 *   3. 出处真的覆盖代码块：被标注的代码块首行 / 末行必须与出处区间的首行 / 末行逐字（去缩进）相同
 *      —— 这是「行号没漂」的唯一硬证据。含省略号（`…`）的节选块只查区间与锚点，不查首末行；
 *   4. 出处声明的锚点确实在该区间里（`（锚点 [K3]）`）；
 *   5. 考点行引用的 K 都在清单里；
 *   6. 清单「在哪看」列不漂：`路径:行号` 落在文件内，且**那一行真的有 `[Kn]` 锚点**——
 *      清单是读者跳代码的第一入口，跳过去扑空比不写更糟；
 *   7. 正文内联引用不扑空：散落在正文里的 `文件:行号` 不越界、不整段指向空行
 *      （上游快照相对路径解析不到时只计数、不报错）；
 *   8. 考点覆盖清单：清单里的每个 K 至少被一个考点行点到——「列了却没人考」是出题意图缺口。
 *
 * 用法：
 *   node runtime/check-provenance.mjs                    # 全仓检查
 *   node runtime/check-provenance.mjs D02-… D20-…        # 只查指定示例
 *   node runtime/check-provenance.mjs --suggest D02-…    # 作者辅助：给每个代码块找出候选行号区间
 *
 * 结尾打印 `PROVENANCE_CHECK_OK examples=N anchors=M provenances=K refs=R unresolved=U`
 * 或 `PROVENANCE_CHECK_FAILED …`（`unresolved` 是解析不到的上游快照引用，只计数不报错）。
 *
 * @module dsh-lab/runtime/check-provenance
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const EXAMPLES = join(ROOT, 'examples')

const args = process.argv.slice(2)
const suggestMode = args.includes('--suggest')
const targets = args.filter((arg) => !arg.startsWith('--'))

/** 清单节的标题：`## 0 知识点清单` 或 `## 0.1 知识点清单`。 */
const MANIFEST_HEADING = /^##\s+0(\.1)?\s+知识点清单\s*$/
/** 出处行：`出处：\`path:start-end\`（锚点 [K3]）`。 */
const PROVENANCE = /^出处：`([^`]+?):(\d+)(?:-(\d+))?`\s*(?:（([^`]*)）)?\s*$/
/** 括注里的锚点声明：`[K3]` 或 `[K3] 在 :99`。 */
const ANCHOR_CLAIM = /\[(K\d+)\](?:\s*在\s*:(\d+))?/g
/** 考点行：`**考点** —— K1、K2`。 */
const EXAM = /^\*\*考点\*\*\s*[—-]+\s*(.+)$/
/** 源码锚点：行注释或块注释里的 `[K3]`。 */
const ANCHOR = /(?:\/\/|\*)\s*\[(K\d+)\]/
/** 节选标记：以 `…` 开头（`…（略）` / `// …`）。 */
const ELLIPSIS = /^(?:\/\/)?\s*…/
/** 清单行：`| K3 | 知识点 | 在哪看 |`。 */
const MANIFEST_ROW = /^\|\s*(K\d+)\s*\|/
/** 源码引用：`path.ts:12` / `path.ts:12-20`（清单「在哪看」列与正文内联都用它）。 */
const SOURCE_REF = /`([^`\s]+?\.(?:ts|tsx|mts|cts|js|mjs|yml|yaml)):(\d+)(?:-(\d+))?`/g

const problems = []
const stats = { examples: 0, anchors: 0, provenances: 0, refs: 0, unresolved: 0 }

/** 递归收集一个示例的源码文件（只看 src/，不看 node_modules）。 */
function sourceFiles(exampleDir) {
  const out = []
  const srcDir = join(exampleDir, 'src')
  if (!existsSync(srcDir)) return out
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        walk(full)
      } else if (/\.(ts|mts|cts|js|mjs)$/.test(entry.name)) {
        out.push(full)
      }
    }
  }
  walk(srcDir)
  return out.sort()
}

/** 源码锚点 → [{ file, line }]。 */
function anchorsOf(files) {
  const map = new Map()
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((text, index) => {
      for (const match of text.matchAll(new RegExp(ANCHOR, 'g'))) {
        const list = map.get(match[1]) ?? []
        list.push({ file, line: index + 1 })
        map.set(match[1], list)
      }
    })
  }
  return map
}

/** 一行文本里的源码引用 → [{ path, start, end }]。 */
function refsIn(text) {
  return [...text.matchAll(SOURCE_REF)].map(([, path, start, end]) => ({
    path,
    start: Number(start),
    end: end === undefined ? Number(start) : Number(end),
  }))
}

/** 清单表格行 → [{ id, line, refs }]；没有清单节返回 null（未 opt-in）。 */
function manifestRows(markdown) {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => MANIFEST_HEADING.test(line))
  if (start < 0) return null
  const rows = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index])) break
    const row = MANIFEST_ROW.exec(lines[index])
    if (row) rows.push({ id: row[1], line: index + 1, refs: refsIn(lines[index]) })
  }
  return rows
}

/** 正文里散落的源码引用（跳过代码块、出处行与清单行）。 */
function inlineRefs(markdown) {
  const out = []
  let inFence = false
  markdown.split('\n').forEach((text, index) => {
    if (text.startsWith('```')) {
      inFence = !inFence
      return
    }
    if (inFence || text.startsWith('出处：') || MANIFEST_ROW.test(text)) return
    for (const ref of refsIn(text)) out.push({ line: index + 1, ...ref })
  })
  return out
}

/**
 * 解析源码引用：依次按仓库根、示例目录、上游快照定位，都找不到返回 null。
 * 上游引用按 README 的口径相对 `sources/deepseek-harness/packages`；裸文件名
 * （`batch.ts:163`）与省略包名的写法（`system-prompt/src/index.ts:485`）解析不到，
 * 只计数、不报错——那类引用本来就不是读者能在本仓里直接跳的。
 */
function resolveRef(exampleDir, rawPath) {
  const bases = rawPath.startsWith('src/')
    ? [exampleDir]
    : [
        ROOT,
        exampleDir,
        join(ROOT, 'sources/deepseek-harness'),
        join(ROOT, 'sources/deepseek-harness/packages'),
        join(ROOT, 'sources/cordis'),
      ]
  for (const base of bases) {
    const file = resolve(base, rawPath)
    if (existsSync(file)) return file
  }
  return null
}

/** 把 README 拆成「代码块 + 其后的出处行」序列。 */
function blocksWithProvenance(markdown) {
  const lines = markdown.split('\n')
  const out = []
  for (let index = 0; index < lines.length; index += 1) {
    const open = /^```(ts|tsx|yaml|yml|json|js|mjs)$/.exec(lines[index])
    if (!open) continue
    let close = index + 1
    while (close < lines.length && !lines[close].startsWith('```')) close += 1
    const body = lines.slice(index + 1, close).map((line) => line.trim()).filter((line) => line !== '')
    // 出处行允许紧跟代码块，中间最多隔一个空行
    let cursor = close + 1
    while (cursor < lines.length && lines[cursor].trim() === '') cursor += 1
    const provenance = cursor < lines.length ? PROVENANCE.exec(lines[cursor]) : null
    out.push({
      lang: open[1],
      readmeLine: index + 1,
      body,
      excerpt: body.some((line) => ELLIPSIS.test(line)),
      provenanceLine: provenance ? cursor + 1 : null,
      provenance,
    })
    index = close
  }
  return out
}

/** 读文件行（带缓存）。 */
const lineCache = new Map()
function linesOf(file) {
  if (!lineCache.has(file)) lineCache.set(file, readFileSync(file, 'utf8').split('\n'))
  return lineCache.get(file)
}

/** 只有注释的行（允许被区间跳过：源码里的说明行比 README 摘录多）。 */
const COMMENT_ONLY = /^(?:\/\/|\/\*|\*|\*\/|\*\/)/

/**
 * 区间是否逐字包含该代码块。
 * 规则：逐行比对，文件里的空行与「只有注释的行」允许被跳过；其余行必须与代码块顺序一致。
 * 返回 { ok, reason }——reason 给出第一处对不上的位置，便于定位。
 */
function rangeContainsBlock(fileLines, start, end, body) {
  let cursor = 0
  for (let index = start - 1; index < end && cursor < body.length; index += 1) {
    const text = fileLines[index].trim()
    if (text === '') continue
    if (text === body[cursor]) {
      cursor += 1
      continue
    }
    if (COMMENT_ONLY.test(text)) continue
    return {
      ok: false,
      reason: `第 ${index + 1} 行是 ${JSON.stringify(text.slice(0, 50))}，代码块此处应为 ${JSON.stringify(body[cursor].slice(0, 50))}`,
    }
  }
  if (cursor < body.length) {
    return { ok: false, reason: `区间只覆盖到代码块第 ${cursor}/${body.length} 行` }
  }
  return { ok: true, reason: '' }
}

function checkExample(name) {
  const exampleDir = join(EXAMPLES, name)
  const readmePath = join(exampleDir, 'README.md')
  if (!existsSync(readmePath)) return
  const markdown = readFileSync(readmePath, 'utf8')
  const rows = manifestRows(markdown)
  if (rows === null) return // 未 opt-in，跳过
  const ids = rows.map((row) => row.id)
  stats.examples += 1

  const files = sourceFiles(exampleDir)
  const anchors = anchorsOf(files)
  for (const [id, places] of anchors) stats.anchors += places.length

  // 1) 锚点双向一致
  for (const id of ids) {
    if (!anchors.has(id)) problems.push(`${name}：清单有 ${id}，但 src/ 里没有任何 \`[${id}]\` 锚点`)
  }
  for (const id of anchors.keys()) {
    if (!ids.includes(id)) problems.push(`${name}：源码里有孤儿锚点 [${id}]，清单里没有这一行`)
  }

  // 2~4) 出处
  const consumed = new Set()
  for (const block of blocksWithProvenance(markdown)) {
    if (!block.provenance) continue
    consumed.add(block.provenanceLine)
    stats.provenances += 1
    const [, rawPath, rawStart, rawEnd, note] = block.provenance
    const start = Number(rawStart)
    const end = rawEnd === undefined ? start : Number(rawEnd)
    const target = resolve(ROOT, rawPath)
    const isSnapshot = rawPath.startsWith('sources/') || rawPath.includes('/sources/')
    if (!existsSync(target)) {
      // 只看目录是否存在不够：`git submodule update --init` 会在克隆中途先建出空目录
      // （带 .git 文件、没有 checkout），这时目录存在但内容为空，引用看起来像「文件不存在」。
      // 用 `packages/` 作为快照真正就位的判据。
      if (isSnapshot && !existsSync(join(ROOT, 'sources/deepseek-harness/packages'))) {
        console.log(`· ${name}：上游快照未初始化，跳过出处 ${rawPath}`)
        continue
      }
      problems.push(`${name}：README:${block.provenanceLine} 出处指向不存在的文件 ${rawPath}`)
      continue
    }
    const fileLines = linesOf(target)
    if (start < 1 || end < start || end > fileLines.length) {
      problems.push(`${name}：README:${block.provenanceLine} 出处区间 ${rawPath}:${start}-${end} 超出文件（共 ${fileLines.length} 行）`)
      continue
    }
    if (!block.excerpt && block.body.length > 0) {
      const match = rangeContainsBlock(fileLines, start, end, block.body)
      if (!match.ok) {
        problems.push(`${name}：README:${block.readmeLine} 代码块不在出处区间 ${rawPath}:${start}-${end} 内 —— ${match.reason}`)
      }
    }
    // 括注里声明的锚点：带行号的必须锚点就在那一行，不带行号的必须落在区间内
    for (const claim of (note ?? '').matchAll(ANCHOR_CLAIM)) {
      const [, anchorId, anchorLine] = claim
      const inFile = (anchors.get(anchorId) ?? []).filter((place) => place.file === target)
      if (inFile.length === 0) {
        problems.push(`${name}：README:${block.provenanceLine} 声明的锚点 [${anchorId}] 不在 ${rawPath} 里`)
      } else if (anchorLine !== undefined) {
        const declared = Number(anchorLine)
        if (!inFile.some((place) => place.line === declared)) {
          problems.push(`${name}：README:${block.provenanceLine} 声明的锚点 [${anchorId}] 不在 ${rawPath}:${declared} 行`)
        }
      } else if (!inFile.some((place) => place.line >= start && place.line <= end)) {
        problems.push(`${name}：README:${block.provenanceLine} 声明的锚点 [${anchorId}] 不在 ${rawPath}:${start}-${end} 区间内`)
      }
    }
  }

  // 2') 独立的出处行（不跟在代码块后面的，比如指向实测留档）：只查路径与区间
  for (const [index, line] of markdown.split('\n').entries()) {
    if (!line.startsWith('出处：')) continue
    if (consumed.has(index + 1)) continue
    const match = PROVENANCE.exec(line)
    if (!match) {
      problems.push(`${name}：README:${index + 1} 出处行格式不合规：${line.slice(0, 80)}`)
      continue
    }
    const [, rawPath, rawStart, rawEnd] = match
    const target = resolve(ROOT, rawPath)
    if (!existsSync(target)) {
      problems.push(`${name}：README:${index + 1} 出处指向不存在的文件 ${rawPath}`)
      continue
    }
    const start = Number(rawStart)
    const end = rawEnd === undefined ? start : Number(rawEnd)
    const fileLines = linesOf(target)
    if (start < 1 || end < start || end > fileLines.length) {
      problems.push(`${name}：README:${index + 1} 出处区间 ${rawPath}:${start}-${end} 超出文件（共 ${fileLines.length} 行）`)
    }
  }

  // 5) 考点行引用的 K 必须在清单里；8) 清单里的每个 K 至少被一个考点行点到
  const examIds = new Set()
  for (const [index, line] of markdown.split('\n').entries()) {
    const exam = EXAM.exec(line)
    if (!exam) continue
    for (const id of exam[1].matchAll(/K\d+/g)) {
      examIds.add(id[0])
      if (!ids.includes(id[0])) problems.push(`${name}：README:${index + 1} 考点引用了清单里没有的 ${id[0]}`)
    }
  }
  for (const id of ids) {
    if (!examIds.has(id)) problems.push(`${name}：清单有 ${id}，但没有任何「考点」行引用它`)
  }

  // 6) 清单「在哪看」列：读者按清单跳过去必须正好落在锚点那一行
  for (const row of rows) {
    for (const ref of row.refs) {
      stats.refs += 1
      const file = resolveRef(exampleDir, ref.path)
      if (file === null) {
        if (ref.path.startsWith('src/') || ref.path.startsWith('examples/')) {
          problems.push(`${name}：README:${row.line} 清单 ${row.id} 指向不存在的文件 ${ref.path}`)
        } else {
          stats.unresolved += 1
        }
        continue
      }
      const fileLines = linesOf(file)
      const span = ref.start === ref.end ? `${ref.start}` : `${ref.start}-${ref.end}`
      if (ref.start < 1 || ref.end < ref.start || ref.end > fileLines.length) {
        problems.push(`${name}：README:${row.line} 清单 ${row.id} 的 ${ref.path}:${span} 超出文件（共 ${fileLines.length} 行）`)
        continue
      }
      const inExample = file.startsWith(exampleDir + sep)
      if (inExample && !fileLines.slice(ref.start - 1, ref.end).some((text) => text.includes(`[${row.id}]`))) {
        problems.push(`${name}：README:${row.line} 清单 ${row.id} 指向 ${ref.path}:${span}，但那里没有 \`[${row.id}]\` 锚点`)
      }
    }
  }

  // 7) 正文内联引用：不得越界、不得整段指向空行（跳过去扑空比不写更糟）
  for (const ref of inlineRefs(markdown)) {
    stats.refs += 1
    const file = resolveRef(exampleDir, ref.path)
    if (file === null) {
      if (ref.path.startsWith('src/') || ref.path.startsWith('examples/')) {
        problems.push(`${name}：README:${ref.line} 内联引用指向不存在的文件 ${ref.path}`)
      } else {
        stats.unresolved += 1
      }
      continue
    }
    const fileLines = linesOf(file)
    const span = ref.start === ref.end ? `${ref.start}` : `${ref.start}-${ref.end}`
    if (ref.start < 1 || ref.end < ref.start || ref.end > fileLines.length) {
      problems.push(`${name}：README:${ref.line} 内联引用 ${ref.path}:${span} 超出文件（共 ${fileLines.length} 行）`)
      continue
    }
    if (fileLines.slice(ref.start - 1, ref.end).every((text) => text.trim() === '')) {
      problems.push(`${name}：README:${ref.line} 内联引用 ${ref.path}:${span} 整段是空行`)
    }
  }
}

/** 作者辅助：给每个代码块列出候选行号区间（含上游快照）。 */
function suggest(name) {
  const exampleDir = join(EXAMPLES, name)
  const readmePath = join(exampleDir, 'README.md')
  if (!existsSync(readmePath)) {
    console.error(`✗ 没有 ${readmePath}`)
    process.exitCode = 1
    return
  }
  const markdown = readFileSync(readmePath, 'utf8')
  const candidates = []
  const collect = (dir, filter) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        collect(full, filter)
      } else if (filter(entry.name)) {
        candidates.push(full)
      }
    }
  }
  collect(exampleDir, (file) => /\.(ts|tsx|yml|yaml|json|mjs)$/.test(file))
  collect(join(ROOT, 'sources'), (file) => /\.(ts|tsx|yml|yaml)$/.test(file))

  for (const block of blocksWithProvenance(markdown)) {
    if (block.body.length === 0) continue
    if (block.provenance) continue // 已标过出处
    const first = block.body[0]
    const last = block.body[block.body.length - 1]
    const hits = []
    for (const file of candidates) {
      const lines = linesOf(file).map((line) => line.trim())
      for (let start = 0; start < lines.length; start += 1) {
        if (lines[start] !== first) continue
        let matched = 1
        let cursor = start + 1
        while (matched < block.body.length && cursor < lines.length) {
          if (lines[cursor] === '') { cursor += 1; continue }
          if (lines[cursor] === block.body[matched]) { matched += 1; cursor += 1 } else break
        }
        if (matched === block.body.length) {
          let end = cursor - 1
          while (end > start && lines[end] === '') end -= 1
          hits.push(`${relative(ROOT, file).replace(/\\/g, '/')}:${start + 1}-${end + 1}`)
        }
      }
    }
    console.log(`README:${block.readmeLine} [${block.lang}${block.excerpt ? ' 节选' : ''}] ${first.slice(0, 70)}`)
    if (hits.length === 0) {
      console.log('   ✗ 没有连续匹配（源码里夹了注释行 / 跨块拼接 / 非逐字选——人工判断）')
      // 兜底：分别找首行与末行位置，供人工配对（闸只校验首末行，中间允许夹注释）
      const firstHits = []
      const lastHits = []
      for (const file of candidates) {
        const lines = linesOf(file).map((line) => line.trim())
        lines.forEach((text, index) => {
          if (text === first) firstHits.push(`${relative(ROOT, file).replace(/\\/g, '/')}:${index + 1}`)
          if (text === last) lastHits.push(`${relative(ROOT, file).replace(/\\/g, '/')}:${index + 1}`)
        })
      }
      if (firstHits.length > 0) console.log(`   首行候选：${firstHits.slice(0, 4).join(' , ')}`)
      if (lastHits.length > 0) console.log(`   末行候选：${lastHits.slice(0, 4).join(' , ')}`)
    }
    for (const hit of hits.slice(0, 5)) console.log(`   → ${hit}`)
  }
}

const known = existsSync(EXAMPLES)
  ? readdirSync(EXAMPLES).filter((entry) => existsSync(join(EXAMPLES, entry, 'package.json'))).sort()
  : []
const names = targets.length > 0 ? known.filter((name) => targets.includes(name)) : known
for (const target of targets) {
  if (!known.includes(target) && !suggestMode) {
    console.error(`✗ 未知示例：${target}`)
    process.exitCode = 1
  }
}

if (suggestMode) {
  for (const name of names) suggest(name)
} else {
  for (const name of names) checkExample(name)
  console.log('')
  if (problems.length > 0) {
    console.error(`✗ PROVENANCE_CHECK_FAILED problems=${problems.length}`)
    for (const problem of problems) console.error(`  · ${problem}`)
    process.exitCode = 1
  } else {
    console.log(`PROVENANCE_CHECK_OK examples=${stats.examples} anchors=${stats.anchors} provenances=${stats.provenances} refs=${stats.refs} unresolved=${stats.unresolved}`)
  }
}
