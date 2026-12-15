#!/usr/bin/env node
// 用真实的 debug.json 条目去「模拟 Zed 启动」：按 Zed 展开 $ZED_WORKTREE_ROOT 后的
// program/args/rt 原样 spawn（换成 node 的 --inspect-brk=127.0.0.1:0 通道，证明进程能被
// Inspector 接上），再确认 resume 成功并能跑到自然退出。
//
// 这比只看配置字段强：它验证的是「调试器真正会起的那个进程」能不能起来。
//
// 判定规则：
//  - Inspector 没在 stderr 打印 ws 地址、resume 失败、退出码非 0、或收到异常信号 → 失败；
//  - 只有显式交互式示例（D15）在 20s 后仍未自然退出时，按允许的超时终止并记通过；
//  - 参数匹配不到任何配置 → 失败（避免拼错 label 静默通过）。
//  - 子进程继承当前环境（包括 NODE_OPTIONS），不静默清空；真实 Zed 由 js-debug 注入它自己的
//    NODE_OPTIONS/VSCODE_INSPECTOR_OPTIONS，这里保持与真实调试时一致的外部环境。
//
// 用法：node .zed/scripts/check-launch.mjs [label 子串...]
// 缺省检查全部配置；传参时只检查 label 含任一子串的配置。

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resumeInspector, waitForInspectorUrl } from './inspector.mjs'
import { parseJsonc } from './jsonc.mjs'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(SCRIPTS_DIR, '../..')
const DEBUG_PATH = join(ROOT, '.zed/debug.json')
const want = process.argv.slice(2)

const configs = parseJsonc(readFileSync(DEBUG_PATH, 'utf8'))
if (!Array.isArray(configs)) {
  console.error(`✗ ${DEBUG_PATH} 顶层不是数组`)
  console.error('LAUNCH_CHECK_FAIL configs=0 failed=0')
  process.exit(1)
}

const expand = (text) => (typeof text === 'string' ? text.replaceAll('$ZED_WORKTREE_ROOT', ROOT) : text)

const targets = want.length > 0 ? configs.filter((c) => typeof c?.label === 'string' && want.some((w) => c.label.includes(w))) : configs

if (targets.length === 0) {
  console.error(`✗ 没有配置匹配参数：${want.join(' ') || '(空)'}`)
  console.error('LAUNCH_CHECK_FAIL configs=0 failed=0')
  process.exit(1)
}

let failed = 0
for (const config of targets) {
  const cwd = expand(config.cwd)
  const program = expand(config.program)
  const args = (config.args ?? []).map(expand)
  const rt = (config.runtimeArgs ?? []).map(expand)
  // 用端口 0 让 Node 自行选择空闲端口，再从 stderr 解析真实 ws 地址。
  const finalArgs = ['--inspect-brk=127.0.0.1:0', ...rt, program, ...args]

  const result = await run(config.label, cwd, finalArgs, config.label.includes('D15-'))
  if (result.ok) {
    console.log(`✓ ${config.label} :: ${result.note}`)
  } else {
    console.error(`✗ ${config.label} :: ${result.note}`)
    for (const line of result.tail) console.error(`    ${line}`)
    failed += 1
  }
}

const ok = failed === 0
console.log(`LAUNCH_CHECK_${ok ? 'OK' : 'FAIL'} configs=${targets.length} failed=${failed}`)
process.exitCode = ok ? 0 : 1

async function run(label, cwd, args, interactive) {
  const child = spawn('node', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (chunk) => (out += chunk))
  child.stderr.on('data', (chunk) => (out += chunk))
  child.stdin.on('error', () => {
    // 进程提前退出时 stdin 可能 EPIPE；错误由退出状态处理。
  })

  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
    child.once('error', (error) => resolve({ code: null, signal: null, error }))
  })

  // 1) 进程必须停在 --inspect-brk 上，并且 Inspector 在 stderr 报出可连接的 ws 地址。
  let wsUrl
  try {
    wsUrl = await waitForInspectorUrl(child, 8000)
  } catch (error) {
    child.kill('SIGKILL')
    const exitInfo = await exited
    if (exitInfo.error) return { ok: false, note: `spawn 失败：${exitInfo.error.message}`, tail: tail(out) }
    return { ok: false, note: `Inspector 没起来：${error.message}`, tail: tail(out) }
  }

  // 2) 通过 DAP 的 Runtime.runIfWaitingForDebugger 语义放行：必须收到成功响应。
  try {
    await resumeInspector(wsUrl, 5000)
  } catch (error) {
    child.kill('SIGKILL')
    await exited
    return { ok: false, note: `Inspector 接上了但 resume 失败：${error.message}`, tail: tail(out) }
  }

  // 3) 放它跑到底：D15 的 chat 读 stdin，发 Ctrl-D 让它退；其余等自然退出。
  if (interactive) {
    try {
      child.stdin.write('\u0004')
      child.stdin.end()
    } catch {
      // 进程可能已经退出
    }
  }

  let timedOut = false
  const abort = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, 20000)
  const { code, signal, error } = await exited
  clearTimeout(abort)

  const lines = tail(out)
  if (error) return { ok: false, note: `spawn 失败：${error.message}`, tail: lines }
  if (timedOut) {
    if (interactive) {
      return { ok: true, note: 'Inspector 接上、resume 成功；交互式示例 20s 内未自然退出，已按允许的超时终止', tail: lines }
    }
    return { ok: false, note: '20s 内未退出，超时终止（非交互式配置不允许）', tail: lines }
  }
  if (signal) return { ok: false, note: `进程被信号 ${signal} 终止`, tail: lines }
  if (code === 0) return { ok: true, note: 'Inspector 接上、resume 成功并跑到 exit 0', tail: lines }
  return { ok: false, note: `退出码 ${code}`, tail: lines }
}

function tail(output) {
  return output.trim().split('\n').filter(Boolean).slice(-4)
}
