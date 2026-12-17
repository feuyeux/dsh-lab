#!/usr/bin/env node
// 从 examples/ 的事实源（各自 package.json 的 `start`）派生 Zed 调试配置。
//
// 为什么不手写一份清单：手写清单会随 `start` 的命令行升级而漂移。这里只抄 `start` 的真实语义：
//
//   cordis CLI（`start: "cordis"`）
//     → program = node_modules/cordis/bin.js，原样启动。
//     cordis CLI 用 Node 原生类型擦除直接吃 .ts（Node ≥ 22.18 自带），不需要 tsx。
//     注意：pnpm 的 `cordis` 命令会经过 node_modules/.bin/cordis（shell shim，设置 NODE_PATH）再
//     exec bin.js；这里为让调试器直接接管同一入口，直连 bin.js。当前 pnpm 布局下 bin.js 可以
//     从自己的 .pnpm 虚拟 store 解析依赖；若更换安装布局或被直接 link，需要重新确认。
//
//   `node <file>`（C06 / C08）
//     → program = <file>，原样启动（C06 的 --expose-internals 保留）。
//
//   `node --import tsx/esm [--no-warnings] <file> [args...]`（D 系）
//     → program = <file>，args = 运行时参数 + tsx --import + CLI 参数（D15 的 `chat` 子命令）。
//
// 路径写成 `$ZED_WORKTREE_ROOT/...`：Zed 会展开这个变量，换克隆目录不用改配置。
// 注意 `--import tsx/esm` 保持裸子路径形态，由 Node 按该示例自己的 node_modules 解析
// （tsx 是示例的 devDependency）；写成解析后的绝对路径反而绕过了 package exports。
//
// 用法：
//   node .zed/scripts/sync-zed-debug.mjs          # 写回 .zed/debug.json 与清单
//   node .zed/scripts/sync-zed-debug.mjs --check  # 只比对两个文件，不一致 exit 1
//   node .zed/scripts/sync-zed-debug.mjs --help   # 只打印用法，不读写文件
// 末行 `ZED_DEBUG_SYNC_OK examples=N` 表示成功。

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(SCRIPTS_DIR, '../..')
const EXAMPLES_DIR = join(ROOT, 'examples')
const LIST_PATH = join(SCRIPTS_DIR, 'example-debug-configs.json')
const DEBUG_PATH = join(ROOT, '.zed/debug.json')

const USAGE = `用法：
  node .zed/scripts/sync-zed-debug.mjs          生成并写回 .zed/debug.json 和 .zed/scripts/example-debug-configs.json
  node .zed/scripts/sync-zed-debug.mjs --check  只比对上面两个文件，不一致 exit 1
  node .zed/scripts/sync-zed-debug.mjs --help   显示本帮助，不读写文件`

let check = false
for (const arg of process.argv.slice(2)) {
  if (arg === '--check') {
    check = true
  } else if (arg === '--help' || arg === '-h') {
    console.log(USAGE)
    process.exit(0)
  } else {
    console.error(`✗ 未知参数：${arg}`)
    console.error(USAGE)
    process.exit(1)
  }
}

const toPosix = (path) => path.split(sep).join('/')
const examples = readdirSync(EXAMPLES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^[CD]\d{2}-/.test(entry.name))
  .map((entry) => entry.name)
  .sort()

const entries = []
const problems = []

// 有些发布包的 lib/index.js 是打包产物且没有可用的 source map（如 @deepseek-ai/dsh-tools），
// 断点只能停在 lib 产物上、进不了 src/index.ts。runtime/debug-source-deps.mjs 在调试期把
// @deepseek-ai/<pkg> 根导入（及能映射到 src/<subpath>.ts 的子路径导入）重定向到随包发布的
// TypeScript 源码（自带 inline source map）。D 系示例都依赖随包发布 src 的 @deepseek-ai/* 包，
// 因此全部挂上；C 系示例依赖的 cordis/@cordisjs/* 不带 src，不挂。
const SOURCE_REDIRECT = new Set(examples.filter((dir) => dir.startsWith('D')))
// 相对 cwd（示例目录）的路径：Windows 上 Node 26 不接受 `D:/...` 作为 --import 的 module specifier；
// 相对路径跨平台都可用，且 cwd 已钉在示例目录。
const SOURCE_REDIRECT_IMPORT = '../../runtime/debug-source-deps.mjs'

for (const dir of examples) {
  const exampleDir = join(EXAMPLES_DIR, dir)
  const exampleRel = `examples/${dir}`
  const pkg = JSON.parse(readFileSync(join(exampleDir, 'package.json'), 'utf8'))
  const resolved = derive(exampleDir, pkg.scripts?.start)
  if (!resolved) {
    problems.push(`${dir}: 无法从 start 推导入口（start=${JSON.stringify(pkg.scripts?.start)}）`)
    continue
  }
  if (resolved.missing) {
    const missingRel = toPosix(relative(ROOT, resolved.missing))
    problems.push(`${dir}: start 指向的文件不存在：${missingRel}（该示例依赖没装？）`)
  }

  const runtimeArgs = [...resolved.runtimeArgs]
  if (SOURCE_REDIRECT.has(dir)) runtimeArgs.push('--import', SOURCE_REDIRECT_IMPORT)

  entries.push({
    label: `Z ${dir}`,
    adapter: 'JavaScript',
    type: 'node',
    request: 'launch',
    cwd: `$ZED_WORKTREE_ROOT/${exampleRel}`,
    program: `$ZED_WORKTREE_ROOT/${toPosix(relative(ROOT, resolved.programPath))}`,
    args: resolved.args,
    ...(runtimeArgs.length > 0 ? { runtimeArgs } : {}),
    // vscode-js-debug 的 ignore list：只在单步穿过时跳过，不隐藏、仍可下断点。
    // 只跳 Node 内核——本仓库讲的就是 cordis / @deepseek-ai 包的内部行为，F11 要能走进去。
    skipFiles: ['<node_internals>/**'],
    // D 系与 .vscode/launch.json 一致：关闭子进程自动附着，避免调试器跟着
    // subprocess-local 的 runner 等子进程跑（js-debug 的默认值是 true）。
    ...(dir.startsWith('D') ? { autoAttachChildProcesses: false } : {}),
    // D15 的 chat REPL 要读 stdin，必须走集成终端；其余示例用调试控制台。
    console: dir.startsWith('D15-') ? 'integratedTerminal' : 'internalConsole',
    internalConsoleOptions: 'openOnSessionStart',
    sourceMaps: true,
    // 不排除 node_modules：pnpm 的真实落盘路径 (.pnpm/.../node_modules/...) 就在本示例目录下，
    // F11 步入依赖包时要靠这份 source map 映射回 .ts。
    resolveSourceMapLocations: [`$ZED_WORKTREE_ROOT/${exampleRel}/**`],
  })
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`)
  process.exit(1)
}

const header = [
  '// Zed 调试配置 · 由 .zed/scripts/sync-zed-debug.mjs 从 examples/*/package.json 的 start 生成，勿手改。',
  '//',
  '// 用法：在任意示例源码上按 F4 打开「新进程」弹窗，选「Z <示例目录名>」；断点照常停在 .ts 上。',
  '//',
  `// 一条配置对一个示例（${entries.length} 条）。Zed 的调试配置是工作区级的固定列表，没有 .vscode/launch.json 那套`,
  '// preLaunchTask「读当前文件 → 写中间状态 → spawn 子进程」的链路，所以每条配置直接以该示例的真实',
  '// 命令行启动，断点落在示例自己的源码上。',
  '//',
  '// 每条配置的约定：',
  '//  - adapter 固定 "JavaScript"（Zed 内置 vscode-js-debug）；缺 adapter/label 时整个调试弹窗会报错。',
  '//  - cwd 钉在示例目录：cordis.yml / cordis.patch.yml / .env / .dsh-home 都相对 cwd 解析。',
  '//  - program/args/runtimeArgs 抄该示例 start 的真实命令行；D 系示例额外挂调试期源码重定向钩子。',
  '//  - cordis 示例的 start 是 `cordis`（pnpm 会经过 .bin/cordis shim 设置 NODE_PATH）；这里直连',
  '//    node_modules/cordis/bin.js，让调试器接管同一入口。当前 pnpm 布局下依赖可从 .pnpm 虚拟 store',
  '//    解析；换安装布局后需要重新确认。',
  '//  - D 系显式设置 autoAttachChildProcesses: false，与 .vscode/launch.json 对齐。',
  '//  - skipFiles 只跳 node_internals，不跳 node_modules：本仓库讲的就是框架内部行为，F11 要能走进去。',
  '//  - resolveSourceMapLocations 覆盖本示例目录（含 node_modules 的真实落盘路径），不排除依赖包。',
  '//  - D15 的 chat REPL 读 stdin，走 integratedTerminal；其余走调试控制台。',
  '//',
  '// 依赖源码断点：D 系示例挂 runtime/debug-source-deps.mjs，把 @deepseek-ai/<pkg> 包根及可映射的',
  '// 子路径导入重定向到随包发布的 TypeScript 源码（本身没有 source map 的 lib 产物也能步入）。',
  '//',
  '// 校验：node .zed/scripts/parse-zed-debug.mjs（按 Zed 的 schema 规则逐条检查）。',
]

const body = entries.map((entry) => JSON.stringify(entry, null, 2)).join(',\n')
const output = `${header.join('\n')}\n[\n${body.replace(/^/gm, '  ')}\n]\n`
const listOutput = `${JSON.stringify(entries, null, 2)}\n`

if (check) {
  const currentDebug = existsSync(DEBUG_PATH) ? readFileSync(DEBUG_PATH, 'utf8') : ''
  const currentList = existsSync(LIST_PATH) ? readFileSync(LIST_PATH, 'utf8') : ''
  const diffs = []
  if (currentDebug !== output) diffs.push('.zed/debug.json')
  if (currentList !== listOutput) diffs.push('.zed/scripts/example-debug-configs.json')
  if (diffs.length > 0) {
    console.error(`✗ 生成文件与 examples/*/package.json 的 start 不一致：${diffs.join('、')}`)
    console.error('  运行 node .zed/scripts/sync-zed-debug.mjs 重新生成')
    process.exit(1)
  }
} else {
  writeFileSync(DEBUG_PATH, output)
  writeFileSync(LIST_PATH, listOutput)
}

console.log(`ZED_DEBUG_SYNC_OK examples=${entries.length}${check ? ' mode=check' : ''}`)

// ── helpers ────────────────────────────────────────────────────────

function derive(exampleDir, start) {
  if (typeof start !== 'string' || start.trim() === '') return undefined
  const words = start.trim().split(/\s+/)

  if (words[0] === 'cordis') {
    const programPath = join(exampleDir, 'node_modules/cordis/bin.js')
    return {
      programPath,
      args: words.slice(1),
      runtimeArgs: [],
      missing: existsSync(programPath) ? undefined : programPath,
    }
  }

  if (words[0] !== 'node') return undefined

  // node 的选项分两类：
  //  - runtimeArgs：给 Node 进程本身的（--no-warnings、--expose-internals、--import tsx/esm）。
  //    js-debug 把它们放在 **program 之前** 的 node 命令行上，与手敲 `node --import tsx/esm x.ts` 一致。
  //  - args：紧跟在 program 之后的脚本参数（D15 的 `chat` 子命令）。
  const runtimeArgs = []
  let index = 1
  while (index < words.length) {
    const word = words[index]
    if (word === '--import') {
      // 原样保留 `tsx/esm`：它是 package exports 子路径，必须由 Node 按示例的 node_modules 解析。
      runtimeArgs.push('--import', words[index + 1] ?? 'tsx/esm')
      index += 2
      continue
    }
    if (word.startsWith('--')) {
      runtimeArgs.push(word)
      index += 1
      continue
    }
    break
  }

  const script = words[index]
  const rest = words.slice(index + 1)
  if (!script) return undefined

  const programPath = join(exampleDir, script)
  return {
    programPath,
    args: rest,
    runtimeArgs,
    missing: existsSync(programPath) ? undefined : programPath,
  }
}
