#!/usr/bin/env node
/**
 * setup-dep-debug.mjs —— 一条命令完成「依赖源码调试」的全部准备动作。
 *
 * 用法：
 *   node setup-dep-debug.mjs <pkg>... [--cwd 工程目录] [--program src/index.ts]
 *        [--keep a,b] [--ide vscode,zed,openidea] [--link] [--restore] [--no-install] [--dry-run]
 *
 * 自动完成：
 *   1. 识别包管理器（packageManager 字段 → lockfile：pnpm / yarn / npm / bun），缺 node_modules 或缺目标包时自动 install。
 *   2. 缺 typescript（钩子转译需要）时自动 `add -D typescript`。
 *   3. 调 fetch-dep-source.mjs 判定每个包形态，need-upstream 的按版本克隆上游源码。
 *   4. 把钩子复制到 <cwd>/runtime/debug-source-deps.mjs。
 *   5. 生成/合并 IDE 配置（幂等，按 id/name 去重）：.vscode/launch.json、.zed/debug.json、.openidea/run.toml。
 *      launch.json / debug.json 含注释而解析失败时，写到旁边的 *.dep-debug.json 并提示手工合并，绝不覆盖原文件。
 *   6. --link：对 need-upstream 的包，备份 package.json+lockfile 后把依赖指向本地克隆（pnpm/npm/yarn/bun 各自语法）。
 *      包若需构建，脚本会提示而不擅自 build。--restore 用备份还原并重装。
 *   --dry-run 只打印将执行的动作，不改任何东西。
 *
 * 退出码：0 成功；1 失败；2 参数错误。仅依赖 node，外部命令：包管理器、git。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const o = { cwd: process.cwd(), program: undefined, keep: '', ide: 'vscode,zed,openidea', link: false, restore: false, install: true, dry: false }
const pkgs = []
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '--cwd') o.cwd = resolve(args[++i])
  else if (a === '--program') o.program = args[++i]
  else if (a === '--keep') o.keep = args[++i]
  else if (a === '--ide') o.ide = args[++i]
  else if (a === '--link') o.link = true
  else if (a === '--restore') o.restore = true
  else if (a === '--no-install') o.install = false
  else if (a === '--dry-run') o.dry = true
  else if (a.startsWith('--')) { console.error(`未知参数 ${a}`); process.exit(2) }
  else pkgs.push(a)
}
if (pkgs.length === 0 && !o.restore) { console.error('用法: setup-dep-debug.mjs <pkg>... [--cwd dir] [--program file] [--keep a,b] [--ide ...] [--link|--restore] [--no-install] [--dry-run]'); process.exit(2) }

const say = (...m) => console.log(...m)
const rel = p => relative(o.cwd, p) || '.'
const isWin = process.platform === 'win32'
/** Windows 上 pnpm/npm/yarn 是 .cmd，须经 shell 启动；此时给含空白/元字符的参数加引号。 */
const q = a => (isWin && /[\s&|<>^"()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)

/** 执行外部命令（dry-run 只打印）。 */
function run(cmd, argv, cwd = o.cwd) {
  say(`$ ${cmd} ${argv.join(' ')}   (cwd=${cwd})`)
  if (o.dry) return
  const r = spawnSync(cmd, isWin ? argv.map(q) : argv, { cwd, stdio: 'inherit', shell: isWin })
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(' ')} 失败（exit ${r.status}）`)
}

const readJson = p => JSON.parse(readFileSync(p, 'utf8'))
const write = (p, s) => { say(`写入 ${rel(p)}`); if (!o.dry) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s) } }

/** 去掉 JSONC 的注释与尾逗号（字符串内不动）。 */
function parseJsonc(text) {
  let out = ''
  for (let i = 0, str = false; i < text.length; i++) {
    const c = text[i], n = text[i + 1]
    if (str) { out += c; if (c === '\\') out += text[++i]; else if (c === '"') str = false; continue }
    if (c === '"') { str = true; out += c } else if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n' } else if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++ } else out += c
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
}

// ---------- 1. 包管理器 ----------
function detectPm() {
  const pj = existsSync(join(o.cwd, 'package.json')) ? readJson(join(o.cwd, 'package.json')) : {}
  const field = typeof pj.packageManager === 'string' ? pj.packageManager.split('@')[0] : undefined
  if (['pnpm', 'yarn', 'npm', 'bun'].includes(field)) return field
  for (const [f, pm] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm']]) {
    if (existsSync(join(o.cwd, f))) return pm
  }
  return 'npm'
}
const LOCKS = { pnpm: ['pnpm-lock.yaml'], yarn: ['yarn.lock'], npm: ['package-lock.json'], bun: ['bun.lock', 'bun.lockb'] }
const pm = detectPm()
say(`包管理器: ${pm}`)
const installed = name => existsSync(join(o.cwd, 'node_modules', name, 'package.json'))
const BACKUP = join(o.cwd, '.debug-sources', '.backup')

// ---------- --restore ----------
if (o.restore) {
  for (const f of ['package.json', ...(LOCKS[pm] ?? [])]) {
    const b = join(BACKUP, f)
    if (existsSync(b)) { say(`还原 ${f}`); if (!o.dry) copyFileSync(b, join(o.cwd, f)) }
  }
  run(pm, ['install'])
  say('已还原依赖链接。')
  process.exit(0)
}

// ---------- 2. 安装依赖 ----------
if (o.install && (!existsSync(join(o.cwd, 'node_modules')) || pkgs.some(p => !installed(p)))) {
  run(pm, ['install'])
}
if (!o.dry && !installed('typescript') && o.install) {
  say('缺 typescript（钩子转译需要），自动补装为 devDependency')
  run(pm, pm === 'npm' ? ['install', '-D', 'typescript'] : ['add', '-D', 'typescript'])
}

// ---------- 3. 抓取源码 ----------
const fetched = (() => {
  const r = spawnSync(process.execPath, [join(HERE, 'fetch-dep-source.mjs'), ...pkgs, '--cwd', o.cwd, '--json'], { encoding: 'utf8' })
  if (!r.stdout) throw new Error(`fetch-dep-source 无输出：${r.stderr}`)
  return JSON.parse(r.stdout)
})()
for (const r of fetched) say(r.error ? `✗ ${r.name}: ${r.error}` : `✓ ${r.name}@${r.version} [${r.kind}] ${r.breakpointRoot ?? ''}`)
if (fetched.some(r => r.error)) { if (!o.dry) process.exit(1) }

// ---------- 4. 复制钩子 ----------
const hookDst = join(o.cwd, 'runtime', 'debug-source-deps.mjs')
const ourHook = join(HERE, 'debug-source-deps.mjs')
if (existsSync(hookDst) && readFileSync(hookDst, 'utf8') !== readFileSync(ourHook, 'utf8')) {
  say(`⚠ ${rel(hookDst)} 已存在且与技能自带钩子不同（工程自有钩子），保留不覆盖；生成的配置将使用它`)
} else {
  say(`复制钩子 → ${rel(hookDst)}`)
  if (!o.dry) { mkdirSync(dirname(hookDst), { recursive: true }); copyFileSync(ourHook, hookDst) }
}
{
  const gi = join(o.cwd, '.gitignore')
  const cur = existsSync(gi) ? readFileSync(gi, 'utf8') : ''
  if (!/^\/?\.debug-sources\/?$/m.test(cur)) { say('.gitignore += .debug-sources/'); if (!o.dry) writeFileSync(gi, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}.debug-sources/\n`) }
}

// ---------- 5. IDE 配置 ----------
const srcPkgs = fetched.filter(r => r.kind === 'shipped-src').map(r => r.name)
const env = { DEBUG_SOURCE_PKGS: (srcPkgs.length ? srcPkgs : pkgs).join(',') }
if (o.keep) env.DEBUG_SOURCE_KEEP = o.keep
const program = o.program ?? ['src/index.ts', 'src/main.ts', 'index.ts'].find(p => existsSync(join(o.cwd, p))) ?? 'src/index.ts'
const pj = existsSync(join(o.cwd, 'package.json')) ? readJson(join(o.cwd, 'package.json')) : {}
const useTsx = !!(pj.devDependencies?.tsx || pj.dependencies?.tsx)
const loaderArgs = useTsx ? ['--import', 'tsx/esm'] : []
const NAME = `Dep source debug: ${pkgs.join(', ')}`.slice(0, 80)

function mergeJsonConfig(file, listKey, entry, keyField) {
  let doc, text
  if (existsSync(file)) {
    text = readFileSync(file, 'utf8')
    try { doc = parseJsonc(text) } catch {
      const alt = file.replace(/\.json$/, '.dep-debug.json')
      write(alt, JSON.stringify(listKey ? { version: '0.2.0', [listKey]: [entry] } : [entry], null, 2) + '\n')
      say(`⚠ ${rel(file)} 无法解析（含注释？），已写到 ${rel(alt)}，请手工合并`)
      return
    }
  } else doc = listKey ? { version: '0.2.0', [listKey]: [] } : []
  const list = listKey ? (doc[listKey] ??= []) : doc
  const at = list.findIndex(x => x[keyField] === entry[keyField])
  if (at >= 0) list[at] = entry; else list.push(entry)
  if (text && /\/\/|\/\*/.test(text)) say(`⚠ ${rel(file)} 含注释，合并后注释会丢失（原文件备份为 .bak）`)
  if (text && !o.dry) writeFileSync(file + '.bak', text)
  write(file, JSON.stringify(doc, null, 2) + '\n')
}

for (const ide of o.ide.split(',').map(s => s.trim()).filter(Boolean)) {
  if (ide === 'vscode') {
    mergeJsonConfig(join(o.cwd, '.vscode', 'launch.json'), 'configurations', {
      type: 'node', request: 'launch', name: NAME,
      cwd: '${workspaceFolder}', program: `\${workspaceFolder}/${program}`,
      runtimeArgs: [...loaderArgs, '--import', '${workspaceFolder}/runtime/debug-source-deps.mjs'],
      env, skipFiles: ['<node_internals>/**'], sourceMaps: true, resolveSourceMapLocations: ['${workspaceFolder}/**'],
    }, 'name')
  } else if (ide === 'zed') {
    mergeJsonConfig(join(o.cwd, '.zed', 'debug.json'), undefined, {
      label: NAME, adapter: 'JavaScript', type: 'node', request: 'launch',
      cwd: '$ZED_WORKTREE_ROOT', program: `$ZED_WORKTREE_ROOT/${program}`,
      runtimeArgs: [...loaderArgs, '--import', '$ZED_WORKTREE_ROOT/runtime/debug-source-deps.mjs'],
      env, skipFiles: ['<node_internals>/**'], sourceMaps: true, resolveSourceMapLocations: ['$ZED_WORKTREE_ROOT/**'],
    }, 'label')
  } else if (ide === 'openidea') {
    const f = join(o.cwd, '.openidea', 'run.toml')
    const id = `debug:dep-source-${pkgs[0].replace(/[^\w]+/g, '-')}`
    const old = existsSync(f) ? readFileSync(f, 'utf8') : ''
    if (old.includes(`id = "${id}"`)) { say(`${rel(f)} 已有 ${id}，跳过`); continue }
    const imp = [...loaderArgs, '--import', './runtime/debug-source-deps.mjs']
    const arr = a => a.map(x => JSON.stringify(x)).join(', ')
    write(f, `${old}${old && !old.endsWith('\n') ? '\n' : ''}\n[[configurations]]\nid = "${id}"\nname = ${JSON.stringify(NAME)}\nkind = "node"\ncommand = "node"\nargs = [${arr([...imp, program])}]\ncwd = "."\ndebug-adapter = "js-debug"\nenv = { ${Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')} }\nparams = { file = ${JSON.stringify(program)}, nodeOptions = ${JSON.stringify(imp.join(' '))}, arguments = "" }\n`)
    say('  OpenIDEA 另需：Settings › Debugger 关闭 "Do not step into library scripts"（或 .openidea/settings.toml: [debugger] skipLibraryCode = false）')
  } else say(`未知 --ide ${ide}`)
}

// ---------- 6. 链接上游源码 ----------
const upstream = fetched.filter(r => r.kind === 'need-upstream' && r.breakpointRoot)
if (o.link && upstream.length) {
  for (const f of ['package.json', ...(LOCKS[pm] ?? [])]) {
    const src = join(o.cwd, f)
    if (existsSync(src) && !existsSync(join(BACKUP, f))) { say(`备份 ${f}`); if (!o.dry) { mkdirSync(BACKUP, { recursive: true }); copyFileSync(src, join(BACKUP, f)) } }
  }
  for (const r of upstream) {
    const target = resolve(r.breakpointRoot)
    if (!existsSync(join(target, 'lib')) && !existsSync(join(target, 'dist'))) {
      say(`⚠ ${r.name} 的源码目录没有构建产物（lib/dist）。多数包需先在 ${target} 里 build，否则 link 后无入口。`)
    }
    const spec = `${r.name}@${pm === 'pnpm' ? 'link:' : pm === 'npm' ? 'file:' : pm === 'yarn' ? 'portal:' : 'file:'}${target}`
    run(pm, pm === 'npm' ? ['install', spec] : ['add', spec])
  }
  say('已链接。调试完成后执行 --restore 还原 package.json / lockfile。')
} else if (upstream.length) {
  say(`\n以下包需上游源码，已克隆但未链接运行时（加 --link 自动指向）：${upstream.map(r => r.name).join(', ')}`)
}

say('\n完成。选择调试配置：' + NAME)
