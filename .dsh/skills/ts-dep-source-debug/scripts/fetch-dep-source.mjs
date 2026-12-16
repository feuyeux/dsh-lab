#!/usr/bin/env node
/**
 * fetch-dep-source.mjs —— 为任意 TS/JS 工程取依赖包源码，供 IDE 断点调试。
 *
 * 用法：
 *   node fetch-dep-source.mjs <pkg> [<pkg> ...] [--cwd <工程目录>] [--out <目录>] [--json]
 *
 * 对每个包：
 *   1. 从 --cwd（默认 process.cwd()）解析已安装包，取真实路径（realpath，pnpm 符号链接）与版本。
 *   2. 判定源码形态：
 *      - shipped-src     : 包内带 src/ 且含 .ts/.tsx（路径 A，无需下载）
 *      - sourcemap       : lib 产物带 .map 且 sourcesContent 完整（IDE 自行回溯即可）
 *      - need-upstream   : 都没有 → 按 repository + 版本取上游源码（路径 B）
 *   3. need-upstream：依次尝试 tag `v<ver>` / `<ver>` / `<name>@<ver>` / `<name>-v<ver>` / package.json 的 gitHead，
 *      浅克隆（depth 1）到 <out>/<name>@<ver>/，打印包在仓库内的子目录（repository.directory 或扫描得到）。
 *      找不到对应 tag 时**不静默回落默认分支**，除非显式 --allow-head（行号会对不上）。
 *
 * 退出码：0 全部成功；1 存在失败；2 参数错误。仅依赖 node 与 git。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'

const args = process.argv.slice(2)
const opts = { cwd: process.cwd(), out: undefined, json: false, allowHead: false, noClone: false }
const pkgs = []
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '--cwd') opts.cwd = resolve(args[++i])
  else if (a === '--out') opts.out = resolve(args[++i])
  else if (a === '--json') opts.json = true
  else if (a === '--allow-head') opts.allowHead = true
  else if (a === '--no-clone') opts.noClone = true
  else if (a.startsWith('--')) { console.error(`未知参数 ${a}`); process.exit(2) }
  else pkgs.push(a)
}
if (pkgs.length === 0) { console.error('用法: fetch-dep-source.mjs <pkg>... [--cwd dir] [--out dir] [--json] [--allow-head]'); process.exit(2) }
opts.out ??= join(opts.cwd, '.debug-sources')

const log = (...m) => { if (!opts.json) console.log(...m) }

/** 找到 <name>/package.json：不依赖 exports 是否暴露 package.json，沿 node_modules 向上找。 */
function findPackageDir(name, from) {
  let dir = from
  for (;;) {
    const cand = join(dir, 'node_modules', name, 'package.json')
    if (existsSync(cand)) return dirname(realpathSync(cand))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  try { // 兜底：交给 Node 解析（pnpm 虚拟存储、PnP 外的 hoist 等）
    const req = createRequire(join(from, 'package.json'))
    for (const p of req.resolve.paths(name) ?? []) {
      const cand = join(p, name, 'package.json')
      if (existsSync(cand)) return dirname(realpathSync(cand))
    }
  } catch { /* ignore */ }
  // 再兜底：pnpm 未提升的传递依赖只存在于 node_modules/.pnpm/<id>/node_modules/<name>
  for (let dir = from; ; dir = dirname(dir)) {
    const store = join(dir, 'node_modules', '.pnpm')
    if (existsSync(store)) {
      const hits = readdirSync(store).filter(e => !e.startsWith('.')).map(e => join(store, e, 'node_modules', name, 'package.json')).filter(existsSync)
      if (hits.length) return dirname(realpathSync(hits.sort().at(-1))) // 多版本取字典序最大，需精确版本请自行指定
    }
    if (dirname(dir) === dir) break
  }
  return undefined
}

function walk(dir, pred, limit = 4000) {
  const hit = []
  const stack = [dir]
  while (stack.length && hit.length < limit) {
    const d = stack.pop()
    let ents
    try { ents = readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      const p = join(d, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (pred(p)) hit.push(p)
    }
  }
  return hit
}

/** 判定已安装包的源码形态。 */
function classify(pkgDir) {
  const srcDir = join(pkgDir, 'src')
  if (existsSync(srcDir) && walk(srcDir, p => /\.(?:c|m)?tsx?$/.test(p) && !p.endsWith('.d.ts'), 5).length > 0) {
    return { kind: 'shipped-src', detail: srcDir }
  }
  const maps = walk(pkgDir, p => p.endsWith('.js.map') || p.endsWith('.mjs.map'), 20)
  for (const m of maps) {
    try {
      const j = JSON.parse(readFileSync(m, 'utf8'))
      if (Array.isArray(j.sourcesContent) && j.sourcesContent.some(s => typeof s === 'string' && s.length > 0)) {
        return { kind: 'sourcemap', detail: m }
      }
    } catch { /* ignore */ }
  }
  return { kind: 'need-upstream', detail: maps.length ? `有 .map 但无 sourcesContent（${maps.length}+ 个）` : '无 src、无 .map' }
}

/** repository 字段 → 可 git clone 的 https URL。 */
function repoUrl(pkg) {
  let r = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
  if (!r) return undefined
  r = r.trim()
  let m
  if ((m = r.match(/^(github|gitlab|bitbucket):(.+)$/))) return `https://${m[1]}.${m[1] === 'bitbucket' ? 'org' : 'com'}/${m[2]}.git`
  if (/^[\w.-]+\/[\w.-]+$/.test(r)) return `https://github.com/${r}.git`
  r = r.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/^ssh:\/\/git@/, 'https://')
  if ((m = r.match(/^git@([^:]+):(.+)$/))) r = `https://${m[1]}/${m[2]}`
  return r.endsWith('.git') ? r : `${r}.git`
}

function git(argv, cwd) {
  return execFileSync('git', ['-c', 'core.longpaths=true', ...argv], { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
}

function tryFetch(dest, ref) {
  try {
    git(['fetch', '--depth', '1', 'origin', ref], dest)
    git(['checkout', '--quiet', 'FETCH_HEAD'], dest)
    return true
  } catch { return false }
}

/** 在仓库里定位包目录：优先 repository.directory，其次扫描 package.json 的 name 匹配。 */
function locateInRepo(dest, pkg) {
  const dir = typeof pkg.repository === 'object' ? pkg.repository?.directory : undefined
  if (dir && existsSync(join(dest, dir, 'package.json'))) return dir
  if (existsSync(join(dest, 'package.json')) && JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8')).name === pkg.name) return '.'
  const hits = walk(dest, p => basename(p) === 'package.json', 3000)
  for (const h of hits) {
    try {
      if (JSON.parse(readFileSync(h, 'utf8')).name === pkg.name) return dirname(h).slice(dest.length + 1) || '.'
    } catch { /* ignore */ }
  }
  return undefined
}

function fetchUpstream(pkg) {
  const url = repoUrl(pkg)
  if (!url) throw new Error('package.json 无 repository 字段，无法定位上游；请手工指定仓库')
  const dest = join(opts.out, `${pkg.name.replace('/', '__')}@${pkg.version}`)
  if (existsSync(join(dest, '.git'))) {
    let ok = true
    try { git(['rev-parse', '--verify', 'HEAD'], dest) } catch { ok = false }
    if (ok) return { dest, ref: 'cached', repo: url, subdir: locateInRepo(dest, pkg) }
    rmSync(dest, { recursive: true, force: true }) // 上次被中断的半成品
  }
  mkdirSync(dest, { recursive: true })
  git(['init', '--quiet'], dest)
  git(['remote', 'add', 'origin', url], dest)
  const v = pkg.version
  const unscoped = pkg.name.replace(/^@[^/]+\//, '')
  const refs = [`v${v}`, v, `${pkg.name}@${v}`, `${unscoped}@${v}`, `${unscoped}-v${v}`, `${unscoped}-${v}`, `release-${v}`]
  if (pkg.gitHead) refs.push(pkg.gitHead)
  let used
  for (const ref of refs) {
    const full = /^[0-9a-f]{40}$/.test(ref) ? ref : `refs/tags/${ref}`
    if (tryFetch(dest, full)) { used = ref; break }
  }
  if (!used && opts.allowHead && tryFetch(dest, 'HEAD')) used = 'HEAD(版本未对齐！行号可能不符)'
  if (!used) {
    rmSync(dest, { recursive: true, force: true })
    throw new Error(`上游 ${url} 找不到 ${v} 对应的 tag/commit（试过 ${refs.join(', ')}）。可 --allow-head 取默认分支（行号会漂移），或手工 git clone 后 checkout 对应提交`)
  }
  return { dest, ref: used, repo: url, subdir: locateInRepo(dest, pkg) }
}

const results = []
let failed = false
for (const name of pkgs) {
  const r = { name }
  try {
    const dir = findPackageDir(name, opts.cwd)
    if (!dir) throw new Error(`在 ${opts.cwd} 下找不到已安装的 ${name}；先装依赖（pnpm/npm/yarn install）`)
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    r.version = pkg.version
    r.realPath = dir
    Object.assign(r, classify(dir))
    if (r.kind === 'need-upstream' && !opts.noClone) {
      const up = fetchUpstream(pkg)
      r.upstream = up
      r.breakpointRoot = up.subdir ? join(up.dest, up.subdir) : up.dest
    } else if (r.kind === 'shipped-src') {
      r.breakpointRoot = join(dir, 'src')
    }
  } catch (e) {
    r.error = e instanceof Error ? e.message : String(e)
    failed = true
  }
  results.push(r)
}

if (opts.json) console.log(JSON.stringify(results, null, 2))
else {
  for (const r of results) {
    if (r.error) { console.log(`✗ ${r.name}: ${r.error}`); continue }
    console.log(`✓ ${r.name}@${r.version}  [${r.kind}]`)
    console.log(`    真实路径   : ${r.realPath}`)
    if (r.kind === 'shipped-src') console.log(`    源码(断点) : ${r.breakpointRoot}  ← 运行时需调试钩子才会跑到这里`)
    else if (r.kind === 'sourcemap') console.log(`    source map : ${r.detail}  ← 可直接在 IDE 里回溯，无需下载`)
    else {
      console.log(`    上游       : ${r.upstream.repo} @ ${r.upstream.ref}`)
      console.log(`    源码根     : ${r.breakpointRoot}  ← 阅读/对照行号；要让运行时跑它需 link/override`)
    }
  }
}
process.exit(failed ? 1 : 0)
