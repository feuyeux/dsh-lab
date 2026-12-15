/**
 * telemetry-fixture —— 遥测场景的**离线**模型来源：一个脚本化 LlmAdapter +
 * 一个确定性工具。它不是 anthropic-compat 的副本（那份解析 SSE / 拼消息 /
 * 读 usage，被 runtime/check-copies.mjs 守卫）；这里只做一件事——按 model
 * 名字吐出固定的 chunk 序列，让一段会话在没有 key、没有网络的情况下也能
 * 长出真实的 turn / step / usage / tool 事件。
 *
 * 脚本（provider / model 都固定，路由名 `lab-otel` / `scripted`）：
 *   适配器按**会话位置**决定这一次调用做什么，而不是按 model 名切换：
 *   - 请求里还没有 tool 消息、且这是第 2 个 user 消息 → 调 `telemetry_mark`；
 *   - 其余情况 → 一段正文收尾。
 *   这样第 1、3 个 turn 各 1 个 step，第 2 个 turn 有 2 个 step：
 *   sessionStats 的 turns（3）与 steps（4）因此不等，正是下面要解释的口径。
 *
 * 两条约定让输出可逐行复现：
 *   - usage 是写死的常量（下文 USAGE），不读环境、不随机；
 *   - chunk 之间的 1–2ms 间隔只用来把时间戳拉开，具体毫秒数**不打印**，
 *     断言只看"是否为正 / 是否计数"，所以 Node 与 Bun 的输出逐行一致。
 *
 * 出题意图：给遥测场景一个确定性的模型来源——不读 key、不连网络，却能长出真实的
 *   turn / step / usage / tool 事件，让离线对账的每个数字都可逐 token 钉住。
 * 知识点锚点：[K12] [K13]（编号见 README「0 知识点清单」）
 */
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'

/** 脚本化适配器注册的路由名。 */
import { MODEL, PROVIDER, TOOL_NAME } from '../seam.ts'
export { PROVIDER } from '../seam.ts'
/** 唯一的模型名：脚本按会话位置选分支，不靠 model 名。 */
export { MODEL } from '../seam.ts'
/** 夹具注册的工具名（tool/call 与 tool/result 的配对键来自 callId，不是名字）。 */
export { TOOL_NAME } from '../seam.ts'

/** 写死的用量：一个正文 step 与一个工具 step 各一套。 */
const USAGE = {
  text: { inputTokens: 96, outputTokens: 24 },
  tool: { inputTokens: 120, outputTokens: 18 },
} as const

const ANSWER = '遥测脚本化回答：这段正文由夹具产出，用来撑出 text-delta 与 usage。'

/** 逐字符切片：让 ITL 有样本，同时保持文本本身确定。 */
function chars(text: string): string[] {
  return Array.from(text)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

async function* textStream(text: string, usage: { inputTokens: number; outputTokens: number }): AsyncIterable<StreamChunk> {
  await sleep(2)
  yield { type: 'block-start', index: 0, blockType: 'text' }
  for (const char of chars(text)) {
    yield { type: 'text-delta', index: 0, text: char }
    await sleep(1)
  }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* toolCallStream(): AsyncIterable<StreamChunk> {
  await sleep(2)
  const callId = ToolCallId('telemetry-call-1')
  const args = JSON.stringify({ label: 'turn-2' })
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: callId, name: TOOL_NAME, argumentsDelta: args }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: TOOL_NAME, arguments: args } }
  yield { type: 'usage', usage: USAGE.tool }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

/** 脚本化适配器：唯一必须实现的方法是 `stream()`。 */
export class TelemetryFixtureAdapter extends LlmAdapter {
  override providerInfo(provider: string) {
    return { id: provider, name: '脚本化夹具（离线遥测演示用）' }
  }

  override resolveModel(provider: string, model: string) {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 64_000 },
      defaultMaxTokens: 1024,
    })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const userMessages = options.messages.filter(message => message.role === 'user').length
    const sawToolResult = options.messages.some(message => message.role === 'tool')
    // 第 2 个 user 消息所在的那个 turn：先调工具；拿到 tool 结果后再给正文。
    if (userMessages === 2 && !sawToolResult) {
      yield* toolCallStream()
      return
    }
    yield* textStream(ANSWER, USAGE.text)
  }
}

export const name = 'telemetry-fixture'
export const inject = ['llm', 'tools']

export function apply(ctx: Context): void {
  // registerAdapter 是 effect：插件 fiber 销毁即摘掉路由。
  ctx.llm.registerAdapter([PROVIDER], new TelemetryFixtureAdapter())

  ctx.tools.register(
    defineTool({
      name: TOOL_NAME,
      description: '记下一个标签（确定性工具，遥测场景用来撑出 tool/call 与 tool/result 事件）。',
      parameters: {
        label: { type: 'string', required: true, description: '要记下的标签' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            label: { type: 'string', required: true },
            marked: { type: 'boolean', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: `已记下 ${value.label}` }],
      },
      execute(args: unknown) {
        const { label } = args as { label: string }
        return Promise.resolve({ label, marked: true })
      },
    }),
  )
}
