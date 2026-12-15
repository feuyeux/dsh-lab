/**
 * outputs.mjs —— 示例控制台输出的采集与归一化。
 *
 * 「归一化」只做三件与平台/包管理器相关的事，不改程序语义：
 *
 *   * CRLF → LF：Windows 的 git checkout 可能带 CRLF，落盘文件与重放输出要对齐；
 *   * 去掉 pnpm 的脚本横幅：`> pkg@ version start /abs/path` + `> command`（pnpm 10/11
 *     的 `>` 形式）或 `$ command`（旧式回显），外加它前面那一个空行；
 *   * 末尾统一成一个换行，避免不同写入器多/少一个空行。
 *
 * 程序自己的输出**一个字节都不动**：首行空行如果是程序打的，会保留下来。
 *
 * spawn 走 `shell: true` + 单条命令字符串：Windows 上 pnpm 是 `pnpm.cmd`，
 * 不经 shell 直接 spawn 会 ENOENT；单字符串形式不会触发 DEP0190。
 *
 * @module dsh-lab/runtime/lib/outputs
 */
import { spawnSync } from 'node:child_process'
import { runtimeEnv } from './spawn.mjs'

/** pnpm 的脚本横幅：`> pkg@ version start /path`（10/11）或 `$ cmd`（旧式）。 */
const BANNER = /^(?:[>$] \S+@ .*\b(?:start|start:bun)\b|\$ \S)/

/**
 * 不做输出落盘 / 比对的示例：需要真实 key 或交互式 stdin，
 * 输出随凭据与人工输入变化（它们自带 probe-out / chat-real 等专属留档）。
 */
export const OUTPUT_SKIP = new Set([
  'D04-dsh-llm-adapter-demo',
  'D15-dsh-chat-demo',
  'D16-dsh-perf-metrics-demo',
])

/** CRLF / CR → LF。 */
export function normalizeNewlines(text) {
  return String(text).replace(/\r\n?/g, '\n')
}

/**
 * 去掉 pnpm 的脚本横幅，保留程序输出。
 *
 * 横幅固定形态（实测 pnpm 10.34）：空行 → `> pkg@ version script cwd` →
 * `> 命令` → 空行。旧式/其他 reporter 可能只有 `$ 命令` 一行。
 * 用「第一条横幅 + 紧随其后的命令行 + 其后一个空行」定位，避免误吃程序首行空行。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripScriptBanner(text) {
  const lines = normalizeNewlines(text).split('\n')
  const index = lines.findIndex((line) => BANNER.test(line))
  if (index === -1) return lines.join('\n')
  // 常规形态：横幅在最前面（pnpm 把 `$ cmd` 打到 stdout）。
  if (lines.slice(0, index).every((line) => line === '')) {
    // 横幅固定形态：空行 → `> pkg@ …` → `> 命令` → 空行；全部删掉。
    // 程序自己打的首行空行在 `end` 之后，会保留下来（C09 的 S1 前就有一个）。
    let end = index + 1
    if (lines[end] !== undefined && /^[>$] /.test(lines[end])) end += 1
    if (lines[end] === '') end += 1
    return lines.slice(end).join('\n')
  }
  // 另一种形态：`CI=1` 的新 reporter 把横幅打到 stderr，拼接后它出现在程序输出之后。
  // 这时不能按「从横幅切掉后面」处理（会把整份程序输出丢掉），只能就地删掉横幅那几行。
  const kept = []
  for (let line = 0; line < lines.length; line += 1) {
    if (!BANNER.test(lines[line])) {
      kept.push(lines[line])
      continue
    }
    if (line + 1 < lines.length && /^[>$] /.test(lines[line + 1])) line += 1
  }
  return kept.join('\n')
}

/**
 * 落盘 / 比对共用的归一化输出。
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeOutput(text) {
  const normalized = stripScriptBanner(text)
    .replace(/^runtime = (?:node|bun) .*$/m, 'runtime = <runtime>')
    .replace(/\bagent-loop-s6-fail-[a-z0-9]+/g, 'agent-loop-s6-fail-<id>')
    .replace(/\bagent-loop-s6-[a-z0-9]+/g, 'agent-loop-s6-<id>')
    .replace(/\b(context-surface|session-demo|skills-mcp|traj-probe)-[a-z0-9]+/g, '$1-<id>')
    .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>')
    .replace(/\bport \d+ free/g, 'port <port> free')
    .replace(/\bfiber uid \d+ → \d+/g, 'fiber uid <uid> → <uid>')
    .replace(/\bfiber uid[= ]\d+/g, 'fiber uid=<uid>')
    .replace(/dsh-spill-[A-Za-z0-9]+/g, 'dsh-spill-<tmp>')
    .replace(/session-[0-9a-f]{8,}/g, 'session-<id>')
    .replace(/\\[0-9a-f]{12}-/g, '\\<id>-')
    .replace(/C:\\Program Files\\nodejs\\node\.exe/g, '<runtime-exe>')
    .replace(/C:\\Users\\[^"]+?\\bun\.exe/g, '<runtime-exe>')
    .replace(/C:\\\\Program Files\\\\nodejs\\\\node\.exe/g, '<runtime-exe>')
    .replace(/C:\\\\Users\\\\[^"]+?\\\\bun\.exe/g, '<runtime-exe>')
    .replace(/\b(?:node|bun)\.exe\b/g, '<runtime-exe>')
    .replace(/"session\.created_at":\d+/g, '"session.created_at":<epoch-ms>')
    .replace(/durationMs=\d+(?:\.\d+)?/g, 'durationMs=<ms>')
  return `${normalized.replace(/\n+$/, '')}\n`
}

/**
 * 在示例目录里跑一条 pnpm script，返回归一化后的输出。
 *
 * 子进程环境经 `runtimeEnv('node')` 清洗：外部注入的 NODE_OPTIONS / BUN_OPTIONS
 * 不能让「本工程输出」取决于机器状态（与 verify / run 同一口径）。
 *
 * @param {string} exampleDir
 * @param {string} script
 * @param {number} [timeoutMs]
 * @returns {{code: number, text: string}}
 */
export function runScriptOutput(exampleDir, script, timeoutMs = 180_000) {
  const result = spawnSync(`pnpm run ${script}`, {
    cwd: exampleDir,
    env: { ...runtimeEnv('node'), CI: '1' },
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: true,
    maxBuffer: 16 * 1024 * 1024,
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  return { code: result.status ?? 1, text: normalizeOutput(output) }
}
