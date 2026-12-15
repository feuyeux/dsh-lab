#!/usr/bin/env node
// 只读校验：按 Zed 解析 `.zed/debug.json` 的真实规则检查每一条调试配置。
//
// Zed 侧的规则（crates/project/src/debugger/dap/adapters/schema.rs）：
//   1. 文件是 `Config = DebugTaskConfig | json::Value` 的数组，**允许 // / /* */ 注释与尾逗号**；
//   2. 每条必须能反序列化成 DebugTaskConfig，否则报错：
//        adapter（非空字符串，具体适配器名由 Zed 的适配器注册表决定，这里不设白名单）
//        label   （非空）
//        tcp_connection 与 request 至多出现一个、且二选一必选其一（null 视为未提供）
//        request 只能是 launch / attach；tcp_connection 必须是对象
//   3. 标签重复只告警，但「新进程」弹窗里两条同名配置分不清，这里按错误处理。
//
// 其余字段（type / request / program / cwd / env / ...）原样透传给内置的
// vscode-js-debug → node DAP 适配器，由它校验。
//
// 默认还会把整份配置与 `.zed/scripts/example-debug-configs.json` 做逐条深比较；
// 用 `--json <path>` 检查外部文件时跳过这项清单比较。
//
// 用法：node .zed/scripts/parse-zed-debug.mjs [--json <path>] [--help]
// 末行 `ZED_DEBUG_OK configs=N` 表示全部通过；否则打印每条错误并 exit 1。

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parseJsonc } from './jsonc.mjs'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(SCRIPTS_DIR, '../..')
const DEFAULT_PATH = join(ROOT, '.zed/debug.json')
const DEFAULT_LIST_PATH = join(SCRIPTS_DIR, 'example-debug-configs.json')

const USAGE = `用法：
  node .zed/scripts/parse-zed-debug.mjs             校验仓库的 .zed/debug.json 与配置清单
  node .zed/scripts/parse-zed-debug.mjs --json FILE 校验指定的 JSONC 文件（跳过配置清单比较）
  node .zed/scripts/parse-zed-debug.mjs --help      显示本帮助`

const argv = process.argv.slice(2)
let customFile
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  if (arg === '--json') {
    const value = argv[++i]
    if (!value || value.startsWith('--')) fail(['--json 需要一个文件路径'])
    customFile = resolve(process.cwd(), value)
  } else if (arg === '--help' || arg === '-h') {
    console.log(USAGE)
    process.exit(0)
  } else {
    fail([`未知参数：${arg}`])
  }
}
const file = customFile ?? DEFAULT_PATH
const isCustomFile = customFile !== undefined

// ── 1. 读取并解析成 Zed 的 Config 枚举 ─────────────────────────────
let raw
try {
  raw = readFileSync(file, 'utf8')
} catch (error) {
  fail([`读不到 ${file}: ${error.message}`])
}

let parsed
try {
  parsed = parseJsonc(raw)
} catch (error) {
  fail([`${file} 不是合法 JSONC：${error.message}`])
}

if (!Array.isArray(parsed)) {
  fail([`${file} 顶层必须是数组（Zed 把整个文件反序列化为 Vec<Config>），实际是 ${typeof parsed}`])
}
if (parsed.length === 0) {
  // 空数组能通过 Zed 的类型校验，但它没有任何可调试项；而且此后 Zed 是否还会回退读
  // .vscode/launch.json 是版本相关的实现细节，所以这里明确报错而不是放行。
  fail([`${file} 是空数组：没有可调试的配置（回退到 .vscode/launch.json 的行为随 Zed 版本变化，不可依赖）`])
}

// ── 2. 逐条校验 DebugTaskConfig 的必填项 ──────────────────────────
const errors = []
const labels = new Set()

parsed.forEach((config, index) => {
  const where = `configs[${index}]`
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    errors.push(`${where}: 必须是对象`)
    return
  }

  const { adapter, label, request: rawRequest, tcp_connection: rawTcp } = config
  const name = typeof label === 'string' && label.length > 0 ? label : undefined
  const at = name ? `${where}「${name}」` : where
  const request = rawRequest == null ? undefined : rawRequest
  const tcp = rawTcp == null ? undefined : rawTcp

  if (typeof adapter !== 'string' || adapter.length === 0) {
    errors.push(`${at}: 缺 adapter（必须是非空字符串）`)
  }

  if (!name) {
    errors.push(`${at}: 缺 label（或 label 为空字符串）`)
  } else if (labels.has(name)) {
    errors.push(`${at}: label 与前面的配置重复，「新进程」弹窗里会分不清`)
  } else {
    labels.add(name)
  }

  if (request !== undefined && tcp !== undefined) {
    errors.push(`${at}: request 与 tcp_connection 只能二选一`)
  } else if (request === undefined && tcp === undefined) {
    errors.push(`${at}: request 与 tcp_connection 必须出现其中一个`)
  } else if (request !== undefined) {
    if (request !== 'launch' && request !== 'attach') {
      errors.push(`${at}: request=${JSON.stringify(request)}，只能是 launch 或 attach`)
    }
  } else if (typeof tcp !== 'object' || tcp === null || Array.isArray(tcp)) {
    errors.push(`${at}: tcp_connection 必须是对象`)
  }
})

// ── 3. 默认路径下与生成清单逐条深比较 ─────────────────────────────
if (!isCustomFile) {
  let list
  try {
    list = JSON.parse(readFileSync(DEFAULT_LIST_PATH, 'utf8'))
  } catch (error) {
    errors.push(`读不到或无法解析配置清单 ${DEFAULT_LIST_PATH}: ${error.message}`)
  }
  if (list !== undefined) {
    if (!Array.isArray(list)) {
      errors.push(`${DEFAULT_LIST_PATH} 顶层必须是数组`)
    } else {
      if (list.length !== parsed.length) {
        errors.push(`${DEFAULT_LIST_PATH} 有 ${list.length} 条，${file} 有 ${parsed.length} 条`)
      }
      for (let i = 0; i < Math.min(list.length, parsed.length); i++) {
        if (!isDeepStrictEqual(parsed[i], list[i])) {
          const label = typeof parsed[i]?.label === 'string' ? `「${parsed[i].label}」` : ''
          errors.push(`configs[${i}]${label} 与 ${DEFAULT_LIST_PATH} 中的条目不一致：运行 node .zed/scripts/sync-zed-debug.mjs 重新生成`)
        }
      }
    }
  }
}

if (errors.length > 0) fail(errors)

console.log(`ZED_DEBUG_OK configs=${parsed.length} file=${file}`)

// ── helpers ────────────────────────────────────────────────────────
function fail(messages) {
  for (const message of messages) console.error(`✗ ${message}`)
  console.error(`ZED_DEBUG_FAIL errors=${messages.length}`)
  process.exit(1)
}
