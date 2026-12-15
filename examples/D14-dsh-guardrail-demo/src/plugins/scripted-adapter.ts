/**
 * scripted-adapter —— 脚本化 LlmAdapter：离线让"模型"连续重复同一个工具调用。
 *
 * `repeat-tool-reminder` 只对**真实模型步**里的工具调用生效：它按 agent 记账，
 * 且 `exec.agent` 存在才参与（直接 `ctx.tools.execute()` 没有模型可提醒）。
 * 所以这个场景不能再靠 `callTool` 直接驱动管线，而要真的跑一个 turn——本文件
 * 就是那条路上的 provider：`stream()` 产出原始 StreamChunk 协议，脚本决定每一步
 * 说什么，agent-loop 照常开 turn/step、执行工具、消费 inbox。
 *
 * 两条路由（provider 固定 `guardrail-lab`，全程离线、不需要 key）：
 *   - `repeat`：连续 5 次用**相同参数**调 `demo_echo`，第 6 步收尾。
 *     第 2 次的参数键序故意反过来（`maxTokens` 在前）——重复链的键是
 *     (工具名, 深度 key-sort 后的参数)，键序不同仍算同一次调用；
 *   - `switch`：echo ×2 → `demo_alt` ×1 → echo ×2。换工具即换键，链从 1 重新计数。
 *
 * 文件末尾的 name/inject/apply 是 cordis 插件形态：本文件在 cordis.patch.yml 里
 * 声明为一行，`registerAdapter` 内部走 ctx.effect，fiber 销毁时路由自动回收。
 */
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'

/** 本适配器拥有的 provider 路由；agentOptions 里的 provider 必须与它一致。 */
import { PROVIDER, REPEAT_ARGS, REPEAT_CANONICAL_ARGUMENTS, REPEAT_MODEL, SWITCH_MODEL } from '../seam.ts'
export { PROVIDER } from '../seam.ts'

/** 连打同一调用 5 次的路由。 */
export { REPEAT_MODEL } from '../seam.ts'

/** 中途换工具的路由。 */
export { SWITCH_MODEL } from '../seam.ts'

/** 重复场景的「相同参数」：两个字段足以让规范化（key-sort）可观察。 */
export { REPEAT_ARGS } from '../seam.ts'

/**
 * 重复链的规范化键：按 key 排序后 stringify——与守卫内部的 canonicalize() 同形。
 * detailed 提醒里引用的就是这一串，所以它只能是"排序后"的样子。
 */
export { REPEAT_CANONICAL_ARGUMENTS } from '../seam.ts'

type ScriptStep =
  | { kind: 'call'; tool: string; args: Record<string, unknown> }
  | { kind: 'text'; text: string }

const SCRIPTS: Record<string, ScriptStep[]> = {
  [REPEAT_MODEL]: [
    { kind: 'call', tool: 'demo_echo', args: { text: 'same call', maxTokens: 4096 } },
    // 键序反转：JSON.parse 后的对象与上一步只差属性顺序，规范化后是同一个键。
    { kind: 'call', tool: 'demo_echo', args: { maxTokens: 4096, text: 'same call' } },
    { kind: 'call', tool: 'demo_echo', args: { text: 'same call', maxTokens: 4096 } },
    { kind: 'call', tool: 'demo_echo', args: { text: 'same call', maxTokens: 4096 } },
    { kind: 'call', tool: 'demo_echo', args: { text: 'same call', maxTokens: 4096 } },
    { kind: 'text', text: '重复结束：模型应当已经读到提醒。' },
  ],
  [SWITCH_MODEL]: [
    { kind: 'call', tool: 'demo_echo', args: { text: 'same call', maxTokens: 4096 } },
    { kind: 'call', tool: 'demo_echo', args: { text: 'same call', maxTokens: 4096 } },
    // 换一个工具：链的键变成 (demo_alt, {...})，echo 的连击计数清零。
    { kind: 'call', tool: 'demo_alt', args: { text: 'other call' } },
    { kind: 'call', tool: 'demo_echo', args: { text: 'same call', maxTokens: 4096 } },
    { kind: 'call', tool: 'demo_echo', args: { text: 'same call', maxTokens: 4096 } },
    { kind: 'text', text: '换过工具：整条链没有到过阈值。' },
  ],
}

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 120, outputTokens: 12 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(callId: string, tool: string, args: Record<string, unknown>): StreamChunk[] {
  const id = ToolCallId(callId)
  const json = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name: tool, argumentsDelta: json.slice(0, 6) },
    { type: 'tool-call-delta', index: 0, id, name: tool, argumentsDelta: json.slice(6) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: tool, arguments: json } },
    { type: 'usage', usage: { inputTokens: 120, outputTokens: 8 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/**
 * 按 script 逐步推进的适配器：每个 model 路由各有一条脚本、各自计步，
 * 两条路由互不串步。
 */
export class ScriptedAdapter extends LlmAdapter {
  private readonly steps = new Map<string, number>()

  override providerInfo(provider: string) {
    return { id: provider, name: '脚本化（离线演示用）' }
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, defaultMaxTokens: 4096 })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const step = (this.steps.get(options.model) ?? 0) + 1
    this.steps.set(options.model, step)
    const script = SCRIPTS[options.model] ?? []
    const entry = script[step - 1]
    if (entry === undefined) {
      // 脚本耗尽不是"静默变成文本回答"：显式失败，免得把装配错误演成策略行为。
      throw new Error(`scripted-adapter: model "${options.model}" 的脚本只有 ${script.length} 步，第 ${step} 步无内容`)
    }
    const chunks = entry.kind === 'text'
      ? textChunks(entry.text)
      : toolCallChunks(`${options.model}-call-${step}`, entry.tool, entry.args)
    for (const chunk of chunks) yield chunk
  }
}

export const name = 'scripted-adapter'
export const inject = ['llm']

export function apply(ctx: Context): void {
  ctx.llm.registerAdapter([PROVIDER], new ScriptedAdapter())
}
