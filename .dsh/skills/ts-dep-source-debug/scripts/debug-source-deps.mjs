/**
 * debug-source-deps.mjs —— 通用调试钩子（Node >= 22.15 / 23.5，Bun 不支持）。
 *
 * 把「随包发布 src/*.ts、运行时却加载 lib/*.js」的依赖包重定向到 src，并用 TypeScript
 * 把 node_modules 下的 .ts 转译为带 inline source map 的 ESM，让断点落在依赖包真源码上。
 * 源自 dsh-lab/runtime/debug-source-deps.mjs，去掉了 `@deepseek-ai/` 硬编码。
 *
 * 用法（必须在启动命令里 --import，不能在模块体内 await import）：
 *   node --import <此文件> app.ts
 *
 * 环境变量：
 *   DEBUG_SOURCE_PKGS  逗号分隔的包名 / 作用域前缀 / `*`。如 `@scope/*,lodash-es`、`*`（全部）。
 *                      必填：不设置则钩子什么都不改，避免误伤全部依赖。
 *   DEBUG_SOURCE_KEEP  逗号分隔，强制留在 lib 的包（自行 spawn、原生实现、依赖构建产物入口的包）。
 *
 * 规则：包根导入 → src/index.ts；子路径 `<pkg>/<sub>` 解析到 lib/<sub>.(m)js 且 src/<sub>.ts 存在 → 改写；
 * `require()`、CommonJS、无对应源文件、找不到 typescript 的情况保持原样。
 * 包根入口的源码文件可用 DEBUG_SOURCE_ENTRY（默认 `src/index.ts`）调整。
 */
import { existsSync, readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const { createRequire, registerHooks } = nodeModule
if (typeof registerHooks !== 'function') {
  throw new Error('debug-source-deps 需要 node:module.registerHooks（Node >= 22.15 或 >= 23.5）；Bun 不支持，请用 Node 跑调试。')
}

const list = v => (v ?? '').split(',').map(s => s.trim()).filter(Boolean)
const WANT = list(process.env.DEBUG_SOURCE_PKGS)
const KEEP = new Set(list(process.env.DEBUG_SOURCE_KEEP))
const ENTRY = process.env.DEBUG_SOURCE_ENTRY || 'src/index.ts'

function wanted(pkg) {
  if (KEEP.has(pkg)) return false
  return WANT.some(p => p === '*' || p === pkg || (p.endsWith('/*') && pkg.startsWith(p.slice(0, -1))))
}

let typescript
let warned = false
function tryTs(anchor) {
  try {
    const m = createRequire(anchor)('typescript')
    return typeof m?.transpileModule === 'function' ? m : undefined
  } catch { return undefined }
}
function loadTs(filePath) {
  if (typescript) return typescript
  for (const a of [join(process.cwd(), 'package.json'), filePath, fileURLToPath(import.meta.url)]) {
    if (!a) continue
    const m = tryTs(a)
    if (m) return (typescript = m)
  }
  return undefined
}

function isNmTs(url) {
  if (!url.startsWith('file:')) return false
  try {
    const p = fileURLToPath(url)
    return p.endsWith('.ts') && !p.endsWith('.d.ts') && p.includes(`${sep}node_modules${sep}`)
  } catch { return false }
}

const requireOnly = ctx => Array.isArray(ctx?.conditions) && ctx.conditions.includes('require') && !ctx.conditions.includes('import')

/** 从裸说明符取包名（支持 scoped）。 */
function pkgOf(spec) {
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.startsWith('#')) return undefined
  const p = spec.split('/')
  return spec.startsWith('@') ? (p.length >= 2 ? `${p[0]}/${p[1]}` : undefined) : p[0]
}

function redirect(spec, resolved, ctx) {
  const name = pkgOf(spec)
  if (!name || !wanted(name) || requireOnly(ctx)) return undefined
  if (!resolved.url.startsWith('file:') || resolved.format === 'commonjs') return undefined
  const url = new URL(resolved.url)
  // pnpm 真实路径与 npm 一样含 /node_modules/<name>/；取最后一个以兼容 .pnpm 嵌套。
  const marker = `/node_modules/${name}/`
  const at = url.pathname.lastIndexOf(marker)
  if (at < 0) return undefined
  const base = url.pathname.slice(0, at + marker.length)
  const rel = url.pathname.slice(at + marker.length)

  let srcRel
  if (spec === name) srcRel = ENTRY
  else {
    const m = rel.match(/^(?:lib|dist|build|esm)\/(.+)\.(?:m?js)$/)
    if (!m) return undefined
    srcRel = `src/${m[1]}.ts`
  }
  const target = new URL(base + srcRel, url)
  if (!existsSync(fileURLToPath(target))) return undefined
  if (!loadTs(fileURLToPath(url))) {
    if (!warned) {
      warned = true
      console.warn(`[debug-source-deps] 找不到 typescript，无法转译 ${spec} 的源码，保持构建产物入口。请在工程里安装 typescript。`)
    }
    return undefined
  }
  return target
}

if (WANT.length === 0) {
  console.warn('[debug-source-deps] DEBUG_SOURCE_PKGS 未设置，钩子不做任何改写。')
}

registerHooks({
  resolve(spec, ctx, next) {
    const resolved = next(spec, ctx)
    if (WANT.length === 0) return resolved
    const t = redirect(spec, resolved, ctx)
    return t ? { ...resolved, url: t.href, format: 'module', shortCircuit: true } : resolved
  },
  load(url, ctx, next) {
    if (!isNmTs(url) || requireOnly(ctx) || ctx?.format === 'commonjs') return next(url, ctx)
    const path = fileURLToPath(url)
    const ts = loadTs(path)
    if (!ts) return next(url, ctx)
    const source = ts.transpileModule(readFileSync(path, 'utf8'), {
      fileName: path,
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, inlineSourceMap: true, inlineSources: true },
    }).outputText
    return { format: 'module', source, shortCircuit: true }
  },
})
