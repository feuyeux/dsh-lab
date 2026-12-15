/**
 * run-bun-tests.mjs —— `pnpm run test:bun` 的入口：用 Node 拉起 `bun test`，并注入 preload。
 *
 * 为什么不直接写 `bun test`：整棵树含 PTC 执行器，ptc-runtime-node 在加载期 import
 * `node:module` 的 `stripTypeScriptTypes`，Bun 1.4.5 没有这个具名导出，必须由
 * runtime/bun-preload.mjs 在**加载期**重定向；而 preload 还要经 BUN_OPTIONS 一路继承到
 * 孙进程（subprocess-local 的 runner、PTC worker），命令行 --preload 到不了那一层。
 * 与 run-bun.mjs 同因：只有"Node 拉起 Bun"这一层能同时做到两件事。
 *
 * 另外 Bun 1.4.5 不展开 `src` 下面的双星号 glob（会当成测试名过滤器，报 no matches），
 * 所以这里自己递归扫出 `*.test.ts` 再交给 bun；Node 侧的 `--test` 由 Node 自己展开。
 *
 * 与 run-bun.mjs 一样清掉继承来的 NODE_OPTIONS / BUN_OPTIONS：机器上装了 tsx 或设了别的
 * preload 时，跑测试的环境不应取决于外部状态。
 *
 * @module dsh-jobs-demo/runtime/run-bun-tests
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const PRELOAD = fileURLToPath(new URL('./bun-preload.mjs', import.meta.url))
const SRC = fileURLToPath(new URL('../src/', import.meta.url))

/** Bun 用 shell 风格切分 BUN_OPTIONS，但不认引号：反斜杠转义空格，路径统一正斜杠。 */
function escapeBunOptionPath(path) {
  return path.replace(/\\/g, '/').replace(/ /g, '\\ ')
}

/** 递归找出 src 下的测试文件，返回相对工程根的路径（正斜杠）。 */
function testFiles(directory) {
  const found = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...testFiles(absolute))
    else if (entry.name.endsWith('.test.ts')) found.push(absolute)
  }
  return found.sort().map(file => relative(fileURLToPath(new URL('..', import.meta.url)), file).replace(/\\/g, '/'))
}

const files = testFiles(SRC)
if (files.length === 0) {
  console.error('找不到测试文件（src/**/*.test.ts）')
  process.exit(1)
}

// BUN_OPTIONS 不能在这里设：Bun 会把它的内容前置到命令行，`bun test` 就不再是子命令
// 而是「名为 test 的脚本」。所以 preload 只走 CLI 的 --preload；孙进程那一份由 preload
// 自己在加载时写进 process.env.BUN_OPTIONS（见 runtime/bun-preload.mjs）。
const env = { ...process.env }
delete env.NODE_OPTIONS
delete env.BUN_OPTIONS

// 回退候选与 run-bun.mjs 一致：npm 全局包（较新）优先于官方安装器默认位置。
const candidates = [
  process.platform === 'win32'
    ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules', 'bun', 'bin', 'bun.exe')
    : join(dirname(process.execPath), '..', 'lib', 'node_modules', 'bun', 'bin', 'bun'),
  join(homedir(), '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun'),
]
const BUN = candidates.find(existsSync) ?? 'bun'

const child = spawn(BUN, ['test', '--preload', PRELOAD, ...files], {
  env,
  stdio: 'inherit',
  cwd: fileURLToPath(new URL('..', import.meta.url)),
})
child.on('error', (error) => {
  console.error(`无法启动 bun：${error.message}（需要 Bun >= 1.4.4 在 PATH 上）`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  process.exit(signal !== null ? 1 : code ?? 0)
})
