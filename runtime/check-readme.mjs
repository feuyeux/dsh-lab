#!/usr/bin/env node
/**
 * check-readme.mjs —— 示例 README 的结构守卫：把 CONTRIBUTING §5 的约定变成机检。
 *
 * 查八件事：
 *   1. 必需章节齐全：机制、场景、运行、本篇不覆盖、小结；
 *   2. 场景四拍：每个场景节里都有 **装配** → **驱动** → **实测** → **机制**；
 *   3. 页脚：末行是「上一篇：… ｜ 下一篇：…」；
 *   4. 实测片段克制：场景节里的 ```text 块不超过 8 行（全量输出只放「运行」节或落盘文件）；
 *      片段必须留下小节结论所在的那一行，只略重复行——上限 8 行就是为了给证据行留位置；
 *   5. 全量输出去处明确：「运行」节要么内嵌全量输出，要么指向 runtime/out-*.txt；
 *   6. 图表引用完整：README 引用的图都存在，示例里的图都被引用到；
 *   7. 导语标准块：开头 40 行内要有「先跑起来」「学完你能」「前置」三块——读者不必翻到
 *      全文 79% 处才知道怎么跑、学完能做什么；
 *   8. 源码路径可解析：README 里提到的本示例 src/*.ts 路径都要真实存在（改名后的残留
 *      链接与文件树漂移在这里被挡住）。
 *
 * 用法：node runtime/check-readme.mjs
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const EXAMPLES = join(ROOT, 'examples')

const problems = []

/** 章节标题（## / ###）与其正文。 */
function sectionsOf(markdown) {
  const lines = markdown.split('\n')
  const sections = []
  let current = { title: '', level: 0, body: [] }
  for (const line of lines) {
    const heading = /^(#{2,4})\s+(.*)$/.exec(line)
    if (heading) {
      sections.push(current)
      current = { title: heading[2].trim(), level: heading[1].length, body: [] }
      continue
    }
    current.body.push(line)
  }
  sections.push(current)
  return sections.map((section) => ({ ...section, body: section.body.join('\n') }))
}

function hasSection(sections, keyword) {
  return sections.some((section) => section.title.includes(keyword))
}

/** 场景节：标题里带「场景」或编号标记（①…⑤ / S1…S5 / 场景①②）。 */
function isSceneSection(section) {
  return /场景|①|②|③|④|⑤|⑥|S\d/i.test(section.title)
}

function textBlocks(body) {
  const blocks = []
  const pattern = /```text\n([\s\S]*?)```/g
  for (const match of body.matchAll(pattern)) {
    blocks.push(match[1].replace(/\n$/, '').split('\n'))
  }
  return blocks
}

for (const example of readdirSync(EXAMPLES).sort()) {
  const exampleDir = join(EXAMPLES, example)
  const readmePath = join(exampleDir, 'README.md')
  if (!existsSync(readmePath)) continue
  const markdown = readFileSync(readmePath, 'utf8')
  const sections = sectionsOf(markdown)

  // 1) 必需章节
  for (const [keyword, label] of [['机制', '机制'], ['运行', '运行'], ['本篇不覆盖', '本篇不覆盖'], ['小结', '小结']]) {
    if (!hasSection(sections, keyword)) {
      problems.push(`${example}：README 缺必需章节「${label}」`)
    }
  }
  if (!sections.some(isSceneSection)) {
    problems.push(`${example}：README 没有场景节`)
  }

  // 2) 场景四拍（标记允许带注：`**机制（7.1 …）**`）
  //    父节统一提供的拍算数——一节里讲一次装配、下面若干场景各自给实测与机制，是常见写法。
  const parentOf = new Map()
  let currentParent = null
  for (const section of sections) {
    if (section.level <= 2) currentParent = section
    if (currentParent && currentParent !== section) parentOf.set(section, currentParent)
  }
  for (const section of sections.filter(isSceneSection)) {
    // 紧邻下一节更深一层，说明本节是容器——它统一交代装配与驱动，具体的四拍由子节各自分担。
    const next = sections[sections.indexOf(section) + 1]
    if (next && next.level > section.level) continue
    const parent = parentOf.get(section)
    const missing = ['装配', '驱动', '实测', '机制'].filter((beat) => {
      const pattern = new RegExp(`\\*\\*${beat}[^*]*\\*\\*`)
      return !pattern.test(section.body) && !(parent && pattern.test(parent.body))
    })
    if (missing.length > 0) {
      problems.push(`${example}：场景「${section.title}」缺四拍标记 ${missing.join(' / ')}`)
    }
  }

  // 3) 页脚
  const lastLine = markdown.trimEnd().split('\n').at(-1) ?? ''
  if (!/上一篇：.*｜\s*下一篇：/.test(lastLine)) {
    problems.push(`${example}：README 末行不是「上一篇：… ｜ 下一篇：…」页脚（当前末行：${lastLine.slice(0, 60)}）`)
  }

  // 4) 场景节的实测片段不超过 8 行（空行不算内容）。
  //    上限从 5 放宽到 8：5 行时作者只能「留头尾、略中间」，略掉的往往正是结论那一行。
  const MAX_EXCERPT_LINES = 8
  for (const section of sections.filter(isSceneSection)) {
    for (const block of textBlocks(section.body)) {
      const content = block.filter((line) => line.trim() !== '')
      if (content.length > MAX_EXCERPT_LINES) {
        problems.push(`${example}：场景「${section.title}」的实测块 ${content.length} 行（上限 ${MAX_EXCERPT_LINES} 行，全量输出应放「运行」节或 runtime/out-*.txt）`)
      }
    }
  }

  // 5) 全量输出去处
  const runSection = sections.find((section) => section.title.includes('运行'))
  if (runSection) {
    const hasBlock = textBlocks(runSection.body).some((block) => block.length > 5)
    const hasFile = /runtime\/out-[a-z]+\.txt|out-node\.txt|out-bun\.txt/.test(runSection.body)
    if (!hasBlock && !hasFile) {
      problems.push(`${example}：「运行」节既没有全量输出块，也没指向 runtime/out-*.txt`)
    }
  }

  // 6) 图表引用
  const diagramsDir = join(exampleDir, 'diagrams')
  if (existsSync(diagramsDir)) {
    const svgFiles = readdirSync(diagramsDir).filter((file) => file.endsWith('.svg'))
    for (const match of markdown.matchAll(/diagrams\/([\w.-]+\.svg)/g)) {
      if (!existsSync(join(diagramsDir, match[1]))) {
        problems.push(`${example}：README 引用了不存在的图 diagrams/${match[1]}`)
      }
    }
    for (const svg of svgFiles) {
      if (!markdown.includes(`diagrams/${svg}`)) {
        problems.push(`${example}：${svg} 没有被 README 引用`)
      }
    }
  }

  // 7) 导语标准块：读者在开头 40 行内就该知道「怎么跑 / 学完能做什么 / 从哪篇接着读」
  const head = markdown.split('\n').slice(0, 40).join('\n')
  for (const [marker, label] of [['先跑起来', '先跑起来'], ['学完你能', '学完你能'], ['前置', '前置']]) {
    if (!head.includes(marker)) {
      problems.push(`${example}：导语缺「${label}」块（应在开头 40 行内，读者不必翻到全文末尾才知道怎么跑）`)
    }
  }

  // 8) 源码路径可解析：README 提到的本示例 src/*.ts 必须存在。
  //    只看「不带前缀的 src/…」——上游路径形如 packages/…/src/… 或 sources/…/src/…，不归本脚本管。
  const seenPaths = new Map()
  for (const match of markdown.matchAll(/(?<![A-Za-z0-9_./-])(src\/[A-Za-z0-9_.\/-]+\.ts)/g)) {
    const target = match[1]
    if (!seenPaths.has(target)) seenPaths.set(target, match.index)
  }
  for (const [target] of seenPaths) {
    if (!existsSync(join(exampleDir, target))) {
      problems.push(`${example}：README 提到不存在的源码路径 ${target}（改名或删除后没同步）`)
    }
  }
}

if (problems.length > 0) {
  console.error(`✗ README_CHECK_FAILED ${problems.length} 处`)
  for (const problem of problems) console.error(`  · ${problem}`)
  process.exit(1)
}
console.log('README_CHECK_OK 必需章节齐全 · 场景四拍齐 · 页脚统一 · 实测片段克制 · 图表引用完整 · 导语标准块 · 源码路径可解析')
