/**
 * pre-tool-policy.mjs —— 一个**未做任何改动**的 Claude Code command hook。
 *
 * Claude Code 的 hook 契约只有三条：JSON 从 stdin 进来、退出码决定拦不拦、
 * stdout 的 JSON 表达结构化决定。本脚本就按这三条写，不 import 任何
 * `@deepseek-ai/*`；把它原样拷进一个 CC 工程也照跑。dsh 这一侧由
 * `@deepseek-ai/dsh-hooks-claude-code` 把 `PreToolUse` 映射到
 * `tools/pre-execute` 拦截缝，命令本身经 `ctx.shell` 起进程。
 *
 * 两种模式（由 hooks.json 的 command 行尾参数决定，同一份脚本两个策略组）：
 *
 *   allow  一律回 `permissionDecision: "allow"`——演示「结构化 stdout 决定」
 *   guard  `tool_input.text` 含 HOOK-DENY-ME 才 deny，否则不表态（exit 0）
 *
 * 两个 hook 同时命中同一个工具时由 `mergeHookOutputs` 归并：deny > ask > allow，
 * 所以 allow 组的放行压不过 guard 组的 deny——这就是「最严者胜」的可运行证据。
 *
 * 每次调用都把 stdin 上的**原始输入**追加到 hook-witness.jsonl：hook 的输入是
 * 运行时不可见的（它只活在进程 stdin 上），落一份见证文件，场景才能把它打印出来。
 */
import { appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// 见证文件默认落在脚本旁边；D12_HOOK_WITNESS 是测试用的落点覆盖（hook 进程本来就会
// 收到 dsh 注入的环境变量，例如 CLAUDE_PROJECT_DIR，这里只是同一个通道的另一个键）。
const WITNESS = process.env.D12_HOOK_WITNESS ?? join(HERE, 'hook-witness.jsonl')
const mode = process.argv[2] ?? 'allow'

/** 一次运行的完整 stdin（CC 写 JSON + 换行；这里不假设它一定合法）。 */
const raw = await text(process.stdin)
let payload = {}
try {
  payload = JSON.parse(raw)
} catch {
  payload = { unparsable: raw.slice(0, 200) }
}

appendFileSync(WITNESS, JSON.stringify({ mode, pid: process.pid, payload }) + '\n')

const toolText = payload?.tool_input?.text
const deny = mode === 'guard' && typeof toolText === 'string' && toolText.includes('HOOK-DENY-ME')

if (deny) {
  // 干净退出（exit 0）+ 结构化 stdout：permissionDecision 走的是
  // hookSpecificOutput 这一路，顶层 decision 只认 approve/block。
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'BLOCKED-BY-GUARD-HOOK: tool_input.text 含 HOOK-DENY-ME',
    },
  }) + '\n')
} else if (mode === 'allow') {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
  }) + '\n')
}
// guard 不命中：什么都不写、exit 0 = 不表态（既不拦也不放行，等价 ship it）。
