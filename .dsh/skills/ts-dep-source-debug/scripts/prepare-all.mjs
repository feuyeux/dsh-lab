#!/usr/bin/env node
/**
 * prepare-all.mjs —— 对一个根目录下的**所有子工程**批量准备依赖源码（一句话搞定全部示例）。
 *
 * 用法：
 *   node prepare-all.mjs [--root <目录>] [--projects "examples/*"] [--packages "@scope/*,cordis"]
 *        [--clone "cordis"] [--no-install] [--jobs 4] [--json]
 *
 * 参数优先级：命令行 > <root>/.dsh/ts-dep-debug.json > 默认。配置文件示例：
 *   { "projects": ["examples/*"], "packages": ["@deepseek-ai/*", "cordis"], "clone": ["cordis"] }
 *
 * 行为：
 *   1. 发现子工程：匹配 projects 的、含 package.json 的目录（默认 root 下深度 ≤2，排除 node_modules/sources/.git）。
 *   2. 缺 node_modules 的工程自动 install（包管理器按 packageManager 字段 / lockfile 识别）。
 *      随包发布 src 的依赖，install 完源码就已在本地（shipped-src），这就是“下载好了”。
 *   3. 对每个工程的 dependencies/devDependencies 中匹配 packages 的包判定形态（默认只判定、**不克隆**，
 *      因为 typescript 之类的仓库巨大）；仅 need-upstream 且匹配 clone 的包才克隆，且全局按 name@version 去重，存到 <root>/.debug-sources/。
 *   4. 汇总：每工程的 shipped-src / sourcemap / need-upstream 计数、克隆清单、失败项。
 * 退出码：0 无失败；1 有失败。不改任何 IDE 配置（那是 setup-dep-debug.mjs 的事）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const a = process.argv.slice(2)
const cli = {}
for (let i = 0; i < a.length; i++) {
  const k = a[i]
  if (k === '--no-install') cli.install = false
  else if (k === '--json') cli.json = true
  else if (['--root', '--projects', '--packages', '--clone', '--jobs'].includes(k)) cli[k.slice(2)] = a[++i]
  else { console.error(`未知参数 ${k}`); process.exit(2) }
}
const root = resolve(cli.root ?? process.cwd())
let file = {}
const cfgPath = join(root, '.dsh', 'ts-dep-debug.json')
if (existsSync(cfgPath)) file = JSON.parse(readFileSync(cfgPath, 'utf8'))
const list = v => (Array.isArray(v) ? v : String(v ?? '').split(',')).map(s => s.trim()).filter(Boolean)
const projectsPat = list(cli.projects ?? file.projects ?? [])
const packagesPat = list(cli.packages ?? file.packages ?? ['*'])
const clonePat = list(cli.clone ?? file.clone ?? [])
const install = cli.install ?? file.install ?? true
const jobs = Math.max(1, Number(cli.jobs ?? file.jobs ?? 4))

const glob = pat => new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*')}$`)
const match = (name, pats) => pats.some(p => glob(p).test(name))
const posix = p => p.split('\\').join('/')

function discover() {
  const out = []
  const walk = (dir, depth) => {
    if (existsSync(join(dir, 'package.json')) && dir !== root) out.push(dir)
    if (depth >= 2) return
    let ents
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (!e.isDirectory() || ['node_modules', 'sources', '.git', '.debug-sources'].includes(e.name) || e.name.startsWith('.')) continue
      walk(join(dir, e.name), depth + 1)
    }
  }
  walk(root, 0)
  return out.filter(d => projectsPat.length === 0 || match(posix(relative(root, d)), projectsPat))
}

function detectPm(dir) {
  const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const f = typeof pj.packageManager === 'string' ? pj.packageManager.split('@')[0] : undefined
  if (['pnpm', 'yarn', 'npm', 'bun'].includes(f)) return f
  for (const d of [dir, root]) {
    for (const [lock, pm] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm']]) if (existsSync(join(d, lock))) return pm
  }
  return 'npm'
}

const run = (cmd, argv, cwd) => new Promise(res => {
  const c = spawn(cmd, argv, { cwd, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  c.stdout.on('data', d => { out += d }); c.stderr.on('data', d => { out += d })
  c.on('close', code => res({ code, out }))
  c.on('error', e => res({ code: 1, out: String(e) }))
})

async function handle(dir) {
  const name = posix(relative(root, dir))
  const res = { project: name, counts: {}, items: [], errors: [] }
  try {
    const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const deps = Object.entries({ ...pj.dependencies, ...pj.devDependencies })
      .filter(([n, spec]) => !n.startsWith('@types/') && !/^(workspace|link|file|portal):/.test(spec) && match(n, packagesPat)).map(([n]) => n)
    res.installed = existsSync(join(dir, 'node_modules'))
    if (!res.installed && install) {
      const pm = detectPm(dir)
      const r = await run(pm, ['install'], dir)
      if (r.code !== 0) throw new Error(`${pm} install 失败：${r.out.split('\n').slice(-5).join(' | ')}`)
      res.installed = true; res.didInstall = pm
    }
    if (!res.installed) throw new Error('未安装依赖（--no-install）')
    if (deps.length === 0) return res
    const outDir = join(root, '.debug-sources')
    const base = [join(HERE, 'fetch-dep-source.mjs'), '--cwd', dir, '--out', outDir, '--json']
    // 先全部只判定，再对需要克隆且匹配 clone 的包逐个克隆（并发安全：按包分别调用，目录名按 name@version 去重）。
    const probe = spawnSync(process.execPath, [...base, '--no-clone', ...deps], { encoding: 'utf8' })
    const rows = JSON.parse(probe.stdout || '[]')
    for (const r of rows) {
      if (r.kind === 'need-upstream' && match(r.name, clonePat)) {
        const c = spawnSync(process.execPath, [...base, r.name], { encoding: 'utf8' })
        Object.assign(r, JSON.parse(c.stdout || '[{}]')[0] ?? {})
      }
      res.items.push({ name: r.name, version: r.version, kind: r.kind ?? 'error', error: r.error, upstream: r.upstream && { ref: r.upstream.ref, dest: r.upstream.dest } })
      res.counts[r.kind ?? 'error'] = (res.counts[r.kind ?? 'error'] ?? 0) + 1
    }
  } catch (e) { res.errors.push(e instanceof Error ? e.message : String(e)) }
  return res
}

const projects = discover()
if (projects.length === 0) { console.error(`在 ${root} 下没发现匹配 ${JSON.stringify(projectsPat)} 的子工程`); process.exit(1) }
const results = []
let next = 0
await Promise.all(Array.from({ length: Math.min(jobs, projects.length) }, async () => {
  while (next < projects.length) {
    const d = projects[next++]
    const r = await handle(d)
    results.push(r)
    if (!cli.json) console.log(`${r.errors.length ? '✗' : '✓'} ${r.project}${r.didInstall ? ` (已 ${r.didInstall} install)` : ''}  ${JSON.stringify(r.counts)}${r.errors.length ? '  ' + r.errors[0] : ''}`)
  }
}))
results.sort((x, y) => x.project.localeCompare(y.project))

const failed = results.filter(r => r.errors.length || r.items.some(i => i.error))
if (cli.json) console.log(JSON.stringify(results, null, 2))
else {
  const total = {}
  const cloned = new Map()
  for (const r of results) {
    for (const i of r.items) { total[i.kind] = (total[i.kind] ?? 0) + 1; if (i.upstream && !cloned.has(i.upstream.dest)) cloned.set(i.upstream.dest, `${i.name}@${i.version} → ${relative(root, i.upstream.dest)} (${i.upstream.ref})`) }
  }
  console.log(`\n共 ${results.length} 个工程；依赖形态合计 ${JSON.stringify(total)}；失败 ${failed.length}`)
  if (cloned.size) console.log(`已克隆（去重）:\n  ${[...cloned.values()].join('\n  ')}`)
  const need = new Set(results.flatMap(r => r.items.filter(i => i.kind === 'need-upstream' && !i.upstream).map(i => `${i.name}@${i.version}`)))
  if (need.size) console.log(`需上游源码但未克隆（clone 未匹配）:\n  ${[...need].join('\n  ')}`)
  for (const r of failed) for (const m of [...r.errors, ...r.items.filter(i => i.error).map(i => `${i.name}: ${i.error}`)]) console.log(`✗ ${r.project}: ${m}`)
}
process.exit(failed.length ? 1 : 0)
