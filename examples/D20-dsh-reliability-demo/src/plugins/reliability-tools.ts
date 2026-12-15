/**
 * reliability-tools —— 两个"故障道具"工具（cordis 插件形态）。
 *
 * hang_tool：声明 `timeoutMs` 后挂起，只有 `exec.signal` 中止才返回。
 *   `tool-call-timeout-policy` 是**协作式**的：它给 exec.signal 套一层 deadline
 *   并 await 工具自己收敛，然后把结果替换成 TOOL_TIMEOUT。所以工具必须尊重
 *   signal（源码注释原话：a tool declares `timeoutMs` and promises to honor
 *   `exec.signal`）——不尊重 signal 的工具会让策略一直等到它自己返回。
 *
 * big_output：一次产出几十行文本（数百字符），给 pruner / basic compaction 当原料。
 *
 * 出题意图：工具这一侧刻意写得极简——只声明预算、只等 abort。协作式超时的全部
 *   复杂度都在策略侧（包装器）承担，工具只要**承诺遵守 exec.signal**；不守承诺的
 *   工具会让策略一直等到它自己返回。
 * 知识点锚点：[K7] [K8]（编号见 README「0 知识点清单」）
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import { probe } from '../seam.ts'

/** hang_tool 的超时预算（毫秒）：足够短以便测试秒级完成，又足够长以便观察到"真的挂住了"。 */
export const HANG_TIMEOUT_MS = 60

export const name = 'reliability-tools'
export const inject = ['tools']

export function apply(ctx: Context): void {
  ctx.tools.register(
    defineTool({
      name: 'hang_tool',
      description: '挂起直到调用方取消（演示协作式超时）。',
      // [K7] 协作式超时的工具侧只有两件事：声明 timeoutMs、承诺遵守 exec.signal。
      // timeout-policy 不 race 工具 Promise、也不 kill 工具——它 await 工具自己收敛。
      timeoutMs: HANG_TIMEOUT_MS,
      parameters: {
        label: { type: 'string', description: '仅用于日志的标签' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            aborted: { type: 'boolean', required: true },
            waitedMs: { type: 'number', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.aborted
            ? `挂起 ${value.waitedMs}ms 后被取消，工具已收敛。`
            : `挂起 ${value.waitedMs}ms 后自行结束（未观察到取消）。`,
        }],
      },
      async execute(_args, exec) {
        probe.hangCalls += 1
        probe.hangTimeoutMs = HANG_TIMEOUT_MS
        const startedAt = Date.now()
        // [K8] 工具侧只等 abort：signal 一到就 resolve，工具**自己**收敛，
        // 策略随后把结果替换成 TOOL_TIMEOUT——工具全程没有被强杀。
        await new Promise<void>((resolve) => {
          if (exec.signal.aborted) return resolve()
          exec.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        const waitedMs = Date.now() - startedAt
        if (exec.signal.aborted) {
          probe.hangAborted = true
          probe.hangAbortAfterMs = waitedMs
        }
        return { aborted: exec.signal.aborted, waitedMs }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'big_output',
      description: '产出一段足够长的日志文本（压缩策略的原料）。',
      parameters: {
        lines: { type: 'number', required: true, description: '行数' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            text: { type: 'string', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args) {
        const lines = Array.from(
          { length: args.lines },
          (_, index) => `[${String(index).padStart(3, '0')}] build/lint/output line with some payload text`,
        )
        const text = lines.join('\n')
        probe.lastBigOutputChars = text.length
        return { text }
      },
    }),
  )
}
