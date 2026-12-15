#!/usr/bin/env node
/**
 * check-links.mjs —— 文档链接守卫：把「读者点得到」变成可执行判据。
 *
 * 查四件事：
 *   1. 相对链接可解析：README / 根文档里每一个 `](…)` 相对路径都要在磁盘上存在；
 *   2. sources/ 链接在子模块就位时可解析（子模块未初始化时跳过并提示，不误伤）；
 *   3. 延伸阅读不得指向裸源码文件——正文说「在 X 一篇里讲」，链接就得是那一篇
 *      （README.md）或官方文档页，不能是 .ts 文件；
 *   4. 外链的形状对：github.com 的永久链接必须钉住 tag 或 commit，
 *      不能指向会漂移的分支名。
 *
 * 用法：node runtime/check-links.mjs（有问题就 exit 1）
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// `new URL('..', import.meta.url)` 已经解析到仓库根（runtime/ 的上一级），带尾斜杠。
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const problems = []
const notes = []

/**
 * 只校验**受版本管理**的 Markdown。
 * 本地工作区残留（.scratch/、旧编号目录）不在版本库里，不该拖垮守卫——
 * 用 git ls-files 取事实源，而不是扫盘。
 */
function trackedMarkdown() {
  let output = ''
  try {
    output = execFileSync('git', ['ls-files', '*.md'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    output = ''
  }
  const files = output.split('\n').map((line) => line.trim()).filter(Boolean)
  // 子模块里的文件 git ls-files 只给 gitlink，不给内容——这里只取仓内的。
  return files.filter((file) => !file.startsWith('sources/')).map((file) => join(ROOT, file))
}

/**
 * 子模块是否就位（sources/<name> 下有实际内容）。
 *
 * `git submodule update --init` 在克隆完成前就会建出目录，里面只有 `.git` 这一个
 * 文件——`readdirSync().length > 0` 会把它误判为「就位」，于是所有指向快照的链接
 * 都被当成坏链。以「除 `.git` 之外还有条目」作为真正 checkout 完成的判据。
 */
function submoduleReady(name) {
  const dir = join(ROOT, 'sources', name)
  if (!existsSync(dir)) return false
  try {
    return readdirSync(dir).some((entry) => entry !== '.git')
  } catch {
    return false
  }
}

const SOURCES_READY = {
  cordis: submoduleReady('cordis'),
  'deepseek-harness': submoduleReady('deepseek-harness'),
}

/** 从 `../../sources/<sub>/<path>` 里取出子模块名与仓内相对路径。 */
function sourcesTarget(target) {
  const match = /sources\/([^/]+)\/(.+)$/.exec(target)
  if (!match) return null
  return { sub: match[1], path: match[2] }
}

const LINK_PATTERN = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

for (const file of trackedMarkdown()) {
  const rel = relative(ROOT, file).replace(/\\/g, '/')
  const text = readFileSync(file, 'utf8')

  for (const match of text.matchAll(LINK_PATTERN)) {
    const raw = match[1]
    if (/^(https?:|mailto:|#)/.test(raw)) {
      // 4. 外链形状：github 永久链接必须钉住 tag / commit
      const github = /github\.com\/[^/]+\/[^/]+\/blob\/([^/]+)\//.exec(raw)
      if (github && /^(main|master|HEAD)$/.test(github[1])) {
        problems.push(`${rel}：外链指向会漂移的分支 ${github[1]}（应钉 tag 或 commit）→ ${raw}`)
      }
      continue
    }
    const target = raw.split('#')[0]
    if (!target) continue
    if (target.startsWith('/')) continue

    // 2. sources/ 链接：子模块就位时校验路径；未就位只提示
    const sources = sourcesTarget(target)
    if (sources) {
      if (!SOURCES_READY[sources.sub]) {
        notes.push(`${rel}：sources/${sources.sub} 未初始化，链接暂不可校验 → ${target}`)
        continue
      }
      const abs = join(ROOT, 'sources', sources.sub, sources.path)
      if (!existsSync(abs)) problems.push(`${rel}：指向不存在的源码路径 → ${target}`)
      continue
    }

    // 1. 普通相对链接
    const abs = resolve(dirname(file), decodeURIComponent(target))
    if (!existsSync(abs)) problems.push(`${rel}：链接不可解析 → ${target}`)
  }

  // 3. 延伸阅读不得指向裸源码
  const lines = text.split(/\r?\n/)
  let inFurther = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^#{2,4}\s/.test(line)) inFurther = /延伸阅读|进一步阅读|延伸/.test(line)
    if (!inFurther) continue
    for (const match of line.matchAll(LINK_PATTERN)) {
      const raw = match[1]
      if (/^(https?:|#)/.test(raw)) continue
      const target = raw.split('#')[0]
      if (!/\.(ts|tsx|js|mjs|jsx)$/.test(target)) continue
      // 允许指向 sources/ 的上游源码（那是「去读源码」的正当去处），不允许指向本示例的 .ts
      if (target.includes('sources/')) continue
      problems.push(`${rel}:${i + 1}：延伸阅读指向裸源码文件（正文说「一篇」，链接应是那一篇）→ ${raw}`)
    }
  }
}

if (notes.length > 0) {
  for (const note of notes) console.log(`· ${note}`)
}
if (problems.length > 0) {
  console.error(`✗ CHECK_LINKS_FAILED ${problems.length} 处`)
  for (const problem of problems) console.error(`  · ${problem}`)
  process.exit(1)
}
console.log(`CHECK_LINKS_OK 相对链接可解析 · 延伸阅读指向文章 · 外链钉住版本${notes.length > 0 ? `（${notes.length} 条待子模块就位后复核）` : ''}`)
