#!/usr/bin/env node
// 依赖源码断点探针：用 `.zed/debug.json` 里某条配置的真实命令行起一个 --inspect-brk 的 Node，
// 验证「断点下在 node_modules/.../@deepseek-ai/<pkg>/src/index.ts」能不能命中。
//
// 实现方式：
//   1. 先从示例 cwd 用 createRequire 定位目标包的 src/index.ts，按调试钩子相同的 TypeScript
//      选项转译，拿到 inline source map，把 TS 行映射到生成行 —— 这一步在启动进程之前完成，
//      避免脚本已经执行过再下断点的竞态。
//   2. 以 --inspect-brk=127.0.0.1:0 启动配置里的真实命令，从 stderr 解析随机端口的 ws 地址。
//   3. 先 Debugger.setBreakpointByUrl 挂上待解析断点，再 Runtime.runIfWaitingForDebugger 放行。
//   4. 只有确认断点绑定 >= 1 处，且进程暂停在目标包 src/index.ts 中该断点实际解析到的位置（V8 可能把
//      函数声明行滑到第一条可执行语句），才打印 BP_PROBE_OK 并 exit 0；其他情况 BP_PROBE_FAIL 并 exit 1。
//
// 用法：node .zed/scripts/probe-bp.mjs <label> <pkg> <ts-line>
// 例：  node .zed/scripts/probe-bp.mjs D09 @deepseek-ai/dsh-tools 169

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire, SourceMap } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { waitForInspectorUrl } from './inspector.mjs'
import { parseJsonc } from './jsonc.mjs'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(SCRIPTS_DIR, '../..')
const [label = 'D09', pkg = '@deepseek-ai/dsh-tools', tsLineArg = '169'] = process.argv.slice(2)
const TS_LINE = Number(tsLineArg)

let child
let ws
let out = ''

main().then(
  () => {
    cleanup()
    process.exitCode = 0
    scheduleForceExit(0)
  },
  (error) => {
    cleanup()
    console.error(`✗ ${error.message}`)
    for (const line of tail(out)) console.error(`    ${line}`)
    console.error(`BP_PROBE_FAIL label=${label}`)
    process.exitCode = 1
    scheduleForceExit(1)
  },
)

async function main() {
  if (!Number.isInteger(TS_LINE) || TS_LINE < 1) {
    throw new Error(`TS 行号必须是正整数：${JSON.stringify(tsLineArg)}`)
  }

  const configs = parseJsonc(readFileSync(join(ROOT, '.zed/debug.json'), 'utf8'))
  if (!Array.isArray(configs)) throw new Error('.zed/debug.json 顶层不是数组')
  const config = configs.find((c) => typeof c?.label === 'string' && c.label.includes(label))
  if (!config) throw new Error(`没找到 label 含 ${label} 的调试配置`)

  const expand = (text) => (typeof text === 'string' ? text.replaceAll('$ZED_WORKTREE_ROOT', ROOT) : text)
  const asArray = (value) => (Array.isArray(value) ? value : [])
  const cwd = expand(config.cwd)
  const program = expand(config.program)
  const runtimeArgs = asArray(config.runtimeArgs).map(expand)
  const args = asArray(config.args).map(expand)

  // 1) 从示例 cwd 解析目标包，定位随包发布的 src/index.ts。
  const requireFromCwd = createRequire(join(cwd, 'package.json'))
  let entryPath
  try {
    entryPath = requireFromCwd.resolve(pkg)
  } catch (error) {
    throw new Error(`无法从 ${cwd} 解析包 ${pkg}：${error.message}`)
  }
  const normalizedEntry = entryPath.replaceAll('\\', '/')
  const marker = `/node_modules/${pkg}/`
  const markerIndex = normalizedEntry.indexOf(marker)
  if (markerIndex < 0) {
    throw new Error(`包 ${pkg} 解析到 ${normalizedEntry}，不在 node_modules 布局中，无法定位 src/index.ts`)
  }
  const sourcePath = resolve(normalizedEntry.slice(0, markerIndex + marker.length), 'src/index.ts')
  if (!existsSync(sourcePath)) {
    throw new Error(`${pkg} 没有随包发布的 src/index.ts：${sourcePath}`)
  }
  const targetReal = realpathSync(sourcePath)

  // 2) 用与 runtime/debug-source-deps.mjs 相同的 TypeScript 选项转译并解析 inline source map。
  let ts
  try {
    ts = requireFromCwd('typescript')
  } catch (error) {
    throw new Error(`示例 ${cwd} 无法解析 typescript：${error.message}`)
  }
  const source = readFileSync(targetReal, 'utf8')
  const outputText = ts.transpileModule(source, {
    fileName: targetReal,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      inlineSourceMap: true,
      inlineSources: true,
    },
  }).outputText
  const mapMatch = /\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/.exec(outputText)
  if (!mapMatch) {
    throw new Error(`转译 ${targetReal} 没有得到 inline source map`)
  }
  let sourceMap
  try {
    sourceMap = new SourceMap(JSON.parse(Buffer.from(mapMatch[1], 'base64').toString('utf8')))
  } catch (error) {
    throw new Error(`无法解析 ${targetReal} 的 inline source map：${error.message}`)
  }
  const generatedLineCount = outputText.split('\n').length
  let generatedLine = -1
  for (let line = 1; line <= generatedLineCount; line++) {
    const origin = sourceMap.findOrigin(line, 0)
    if (origin && origin.lineNumber === TS_LINE) {
      generatedLine = line - 1
      break
    }
  }
  if (generatedLine < 0) {
    throw new Error(
      `source map 存在，但 ${pkg}/src/index.ts 的 TS ${TS_LINE} 行没有映射到任何生成行（注释/空行或不可执行行）`,
    )
  }

  const targetUrl = pathToFileURL(targetReal).href
  const matchesTargetUrl = (url) => {
    if (typeof url !== 'string' || !url.startsWith('file:')) return false
    try {
      return realpathSync(fileURLToPath(url)) === targetReal
    } catch {
      return false
    }
  }

  // 3) 启动真实命令行；Inspector 端口由 Node 分配并从 stderr 解析。
  //    子进程继承当前环境（包括 NODE_OPTIONS），与 check-launch 一致，不静默清空。
  child = spawn('node', ['--inspect-brk=127.0.0.1:0', ...runtimeArgs, program, ...args], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => (out += chunk))
  child.stderr.on('data', (chunk) => (out += chunk))
  child.stdin.on('error', () => {
    // 探针可能提前终止进程，忽略 EPIPE。
  })

  const wsUrl = await waitForInspectorUrl(child, 8000)
  ws = await openWebSocket(wsUrl, 5000)

  const scripts = new Map()
  const pending = new Map()
  let nextId = 1
  let breakpointId
  let bindingLocations = 0
  const resolvedLines = new Set()
  let hitSettled = false
  let resolveHit
  let rejectHit
  const hitPromise = new Promise((resolve, reject) => {
    resolveHit = resolve
    rejectHit = reject
  })
  const settleHit = (error, value) => {
    if (hitSettled) return
    hitSettled = true
    if (error) rejectHit(error)
    else resolveHit(value)
  }
  const rejectPending = (error) => {
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
  }
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        pending.delete(id)
        reject(error)
      }
    })

  ws.addEventListener('message', (event) => {
    let message
    try {
      message = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) request.reject(new Error(message.error.message ?? JSON.stringify(message.error)))
      else request.resolve(message.result ?? {})
      return
    }
    if (message.method === 'Debugger.scriptParsed') {
      scripts.set(message.params.scriptId, message.params.url)
      return
    }
    if (message.method === 'Debugger.breakpointResolved') {
      if (message.params.breakpointId === breakpointId) {
        bindingLocations += 1
        resolvedLines.add(message.params.location?.lineNumber)
      }
      return
    }
    if (message.method === 'Debugger.paused') {
      const frame = message.params.callFrames?.[0]
      const url = frame ? (scripts.get(frame.location.scriptId) ?? '') : ''
      if (
        frame &&
        message.params.reason !== 'Break on start' &&
        resolvedLines.has(frame.location.lineNumber) &&
        matchesTargetUrl(url)
      ) {
        settleHit(null, { url, lineNumber: frame.location.lineNumber })
      }
      // 其他暂停（Break on start、非目标位置等）放行，继续等待目标断点。
      try {
        ws.send(JSON.stringify({ id: nextId++, method: 'Debugger.resume' }))
      } catch {
        // 连接已断开，由 close/error 处理
      }
    }
  })
  ws.addEventListener('close', () => {
    const error = new Error('Inspector WebSocket 在断点命中前关闭')
    rejectPending(error)
    settleHit(error)
  })
  ws.addEventListener('error', () => {
    const error = new Error('Inspector WebSocket 连接出错')
    rejectPending(error)
    settleHit(error)
  })

  await send('Debugger.enable')
  await send('Runtime.enable')
  const breakpoint = await send('Debugger.setBreakpointByUrl', { lineNumber: generatedLine, url: targetUrl })
  if (!breakpoint.breakpointId) {
    throw new Error(`setBreakpointByUrl 没有返回 breakpointId（url=${targetUrl}, lineNumber=${generatedLine}）`)
  }
  breakpointId = breakpoint.breakpointId
  for (const location of breakpoint.locations ?? []) resolvedLines.add(location.lineNumber)
  bindingLocations = (breakpoint.locations ?? []).length

  const timeoutMs = 30000
  const timer = setTimeout(() => settleHit(new Error(`等待断点命中超时（${timeoutMs}ms）`)), timeoutMs)
  const onExit = (code, signal) => settleHit(new Error(`进程在断点命中前退出（code=${code}, signal=${signal}）`))
  child.once('exit', onExit)
  try {
    send('Runtime.runIfWaitingForDebugger').catch((error) => settleHit(error))
    const hit = await hitPromise
    if (bindingLocations < 1) {
      throw new Error(`断点没有绑定到 ${targetUrl}:${generatedLine}（locations=0）`)
    }
    console.log(`${pkg}/src/index.ts 的 TS ${TS_LINE} 行 → 生成行 ${generatedLine}，断点绑定 ${bindingLocations} 处`)
    const resolvedNote = hit.lineNumber === generatedLine
      ? `生成行 ${hit.lineNumber}`
      : `生成行 ${hit.lineNumber}（断点从生成行 ${generatedLine} 解析到这里）`
    console.log(`断点命中：是 ${pkg}/src/index.ts（${resolvedNote}，对应 TS ${TS_LINE} 行）`)
    console.log(`BP_PROBE_OK label=${label} parsed=src hit=true`)
  } finally {
    clearTimeout(timer)
    child.off('exit', onExit)
  }
}

async function openWebSocket(url, timeoutMs = 5000) {
  return new Promise((resolveSocket, reject) => {
    let settled = false
    let timer
    let socket
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) {
        try {
          socket?.close()
        } catch {
          // 已关闭
        }
        reject(error)
      } else {
        resolveSocket(socket)
      }
    }
    try {
      socket = new WebSocket(url)
    } catch (error) {
      finish(error)
      return
    }
    timer = setTimeout(() => finish(new Error(`连接 Inspector 超时（${timeoutMs}ms）`)), timeoutMs)
    socket.addEventListener('open', () => finish(), { once: true })
    socket.addEventListener('error', () => finish(new Error('连接 Inspector WebSocket 失败')), { once: true })
  })
}

function cleanup() {
  try {
    ws?.close()
  } catch {
    // 已关闭
  }
  try {
    child?.kill('SIGKILL')
  } catch {
    // 已退出
  }
}

function scheduleForceExit(code) {
  const timer = setTimeout(() => process.exit(code), 2000)
  timer.unref()
}

function tail(output) {
  return output.trim().split('\n').filter(Boolean).slice(-4)
}
