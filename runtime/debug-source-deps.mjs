/**
 * debug-source-deps.mjs —— 调试配置专用的 Node 解析 / 加载钩子。
 *
 * 很多发布包（如 `@deepseek-ai/dsh-tools`）的 `lib/index.js` 是打包产物且没有
 * 可用的 source map，但同一包的 `src/index.ts` 随包发布。断点调试时仅靠
 * `resolveSourceMapLocations` 无法进入 `src/index.ts`；本钩子把
 * `@deepseek-ai/<pkg>` 这类包根导入（以及能映射到 `src/<subpath>.ts` 的子路径导入，
 * 如 `@deepseek-ai/dsh-tools/pipeline`）解析到该包的 TypeScript 源码，并自己用
 * TypeScript 把 node_modules 下的 `.ts` 转成带 inline source map 的 ESM，
 * 不依赖 tsx 的加载顺序。这样 F7 / 断点都会停在依赖包的 `.ts` 文件里。
 *
 * 用法：在调试配置的 `--import` 中追加
 *   --import <path>/runtime/debug-source-deps.mjs
 * D09 不再在源码里自动加载它（静态 import 在钩子注册前已经加载完依赖，再重定向会
 * 产生 lib / src 两份模块实例）；所有 IDE 调试配置都显式传入 `--import`。普通
 * `pnpm start` 不加载它。只对 `@deepseek-ai/<pkg>` 生效；`require` 条件、CommonJS
 * format、`KEEP_BUILT` 包、没有对应源文件的包保持原样。CJS 局限：若模块通过
 * `require()` 加载，仍走包的 `lib/` 入口而不会重定向到 ESM 源码。
 *
 * TypeScript 依次从「当前 cwd 的 package.json」「被加载文件所在包」「本钩子所在
 * 仓库」解析；找不到时 `resolve` 只警告一次并保持 lib 入口，`load` 落回 nextLoad。
 * 选项不启用 `verbatimModuleSyntax`，避免把只在类型位置使用的值导入保留到运行时。
 *
 * 放行名单：`@deepseek-ai/dsh-subprocess-local` 不能重定向。它的源码版
 * runner 会 `import.meta.url` 判断自己是不是 `.ts`（是就用 `node --import tsx/esm bin.ts` 起
 * 子进程并指向 monorepo 的 tsconfig.base.json），从 src 跑会在独立示例里起不来：
 * 报 `scope exited before its bootstrap consumed the launch request`。保持它走 lib 入口即可。
 * `@deepseek-ai/node-addon-system` 是原生 C 实现（没有 `src/index.ts` 与 TS 子路径），
 * 也留在 lib 上避免无意义的源码解析。
 *
 * 仅适用于 Node：依赖 `node:module.registerHooks`（Node >= 22.15 / 23.5）。Bun 没有该
 * API，直接 import 本文件会抛出明确的错误；D09 的普通 Bun 运行不加载本文件。
 */
import { existsSync, readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const { createRequire, registerHooks } = nodeModule
if (typeof registerHooks !== 'function') {
  throw new Error(
    'runtime/debug-source-deps.mjs requires node:module.registerHooks (Node.js >= 22.15 or >= 23.5). '
    + 'This runtime does not provide it (Bun does not implement registerHooks); run the example without the debug hook.',
  )
}

/** 这些包必须留在 lib/ 构建产物路径上（自身 spawn / 原生实现依赖构建产物入口）。 */
const KEEP_BUILT = new Set([
  '@deepseek-ai/dsh-subprocess-local',
  '@deepseek-ai/node-addon-system',
])

let typescript
let warnedMissingTypeScript = false

/**
 * 尝试从一个 anchor 解析 typescript；失败不缓存（之后可能换了可解析的目录）。
 * @param {string} anchor - createRequire 的解析基准（绝对文件路径或 file URL）。
 * @returns {typeof import('typescript') | undefined} 可用的 TypeScript 模块，或 undefined。
 */
function tryRequireTypeScript(anchor) {
  try {
    const loaded = createRequire(anchor)('typescript')
    return typeof loaded?.transpileModule === 'function' ? loaded : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析 TypeScript：依次尝试当前 cwd、被加载文件路径、本钩子所在仓库。
 * @param {string} [filePath] - 正在解析 / 加载的文件路径，用于从依赖包向上找 node_modules。
 * @returns {typeof import('typescript') | undefined} TypeScript 模块；找不到时每次重试，不缓存 null。
 */
function loadTypeScript(filePath) {
  if (typescript !== undefined) return typescript
  const anchors = []
  if (process.cwd()) anchors.push(join(process.cwd(), 'package.json'))
  if (filePath) anchors.push(filePath)
  anchors.push(fileURLToPath(import.meta.url))
  for (const anchor of anchors) {
    const loaded = tryRequireTypeScript(anchor)
    if (loaded !== undefined) {
      typescript = loaded
      return typescript
    }
  }
  return undefined
}

function isNodeModulesTypeScript(url) {
  if (!url.startsWith('file:')) return false
  try {
    const path = fileURLToPath(url)
    return path.endsWith('.ts') && path.includes(`${sep}node_modules${sep}`)
  } catch {
    return false
  }
}

function transpileNodeModulesTypeScript(url) {
  const path = fileURLToPath(url)
  const ts = loadTypeScript(path)
  if (ts === undefined) return null
  const source = readFileSync(path, 'utf8')
  return ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      inlineSourceMap: true,
      inlineSources: true,
    },
  }).outputText
}

/** 只把 ESM import 转到源码；`require()` 的 require 条件保持构建产物入口。 */
function isRequireOnly(context) {
  const conditions = context?.conditions
  return Array.isArray(conditions)
    && conditions.includes('require')
    && !conditions.includes('import')
}

/**
 * 把 `@deepseek-ai/<pkg>` 或映射到源码的 `@deepseek-ai/<pkg>/<subpath>` 解析到 `.ts`。
 * @param {string} specifier - 原始 import 说明符。
 * @param {{ url: string, format?: string }} resolved - nextResolve 的结果。
 * @param {{ conditions?: readonly string[] }} context - resolve 钩子上下文。
 * @returns {URL | undefined} 源码文件 URL；不该重定向时返回 undefined。
 */
function sourceRedirectTarget(specifier, resolved, context) {
  if (!specifier.startsWith('@deepseek-ai/')) return undefined
  const parts = specifier.split('/')
  if (parts.length < 2 || parts[1] === '') return undefined
  const packageName = `${parts[0]}/${parts[1]}`
  if (KEEP_BUILT.has(packageName)) return undefined
  if (isRequireOnly(context)) return undefined
  if (!resolved.url.startsWith('file:')) return undefined
  if (resolved.format === 'commonjs') return undefined

  const url = new URL(resolved.url)
  const marker = `/node_modules/${packageName}/`
  const at = url.pathname.indexOf(marker)
  if (at < 0) return undefined
  const packageBase = url.pathname.slice(0, at + marker.length)
  const relativeFromPackage = url.pathname.slice(at + marker.length)

  const isRoot = specifier === packageName
  let sourceRelative
  if (isRoot) {
    sourceRelative = 'src/index.ts'
  } else {
    // 子路径只在解析结果为 <pkg>/lib/<subpath>.js|mjs 且 <pkg>/src/<subpath>.ts 存在时重定向。
    if (!relativeFromPackage.startsWith('lib/')) return undefined
    const builtRelative = relativeFromPackage.slice('lib/'.length)
    const extension = builtRelative.match(/\.(?:m?js)$/)
    if (!extension) return undefined
    sourceRelative = `src/${builtRelative.slice(0, -extension[0].length)}.ts`
  }

  const sourceUrl = new URL(packageBase + sourceRelative, url)
  if (!existsSync(fileURLToPath(sourceUrl))) return undefined
  if (loadTypeScript(fileURLToPath(url)) === undefined) {
    if (!warnedMissingTypeScript) {
      warnedMissingTypeScript = true
      console.warn(
        `[debug-source-deps] 找不到 typescript（已尝试 cwd、依赖包路径与钩子所在仓库）；`
        + `无法转译 ${specifier} 的 src，保持 lib 入口。请在示例目录安装 typescript 或从示例目录启动调试。`,
      )
    }
    return undefined
  }
  return sourceUrl
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context)
    if (!specifier.startsWith('@deepseek-ai/')) return resolved
    const sourceUrl = sourceRedirectTarget(specifier, resolved, context)
    if (sourceUrl === undefined) return resolved
    return { ...resolved, url: sourceUrl.href, format: 'module', shortCircuit: true }
  },

  load(url, context, nextLoad) {
    if (!isNodeModulesTypeScript(url)) return nextLoad(url, context)
    if (isRequireOnly(context) || context?.format === 'commonjs') return nextLoad(url, context)
    const source = transpileNodeModulesTypeScript(url)
    if (source === null) return nextLoad(url, context)
    return { format: 'module', source, shortCircuit: true }
  },
})
