/**
 * scripted-adapter —— 脚本化 LlmAdapter：不接任何模型服务，把一次真实 turn 跑出来。
 *
 * LlmAdapter 是 dsh 的 provider 缝：只需实现 `stream()`，按原始 StreamChunk
 * 协议（block-start → delta → block-end → usage → finish）产出增量。注册进
 * `ctx.llm.registerAdapter()` 后，agent-loop 对它的驱动与真实 provider 完全
 * 一致——turn/start、tool/call、tool/result、agent/turn-stopping、turn/end
 * 全都真实发生，只是"模型要说什么"由本文件按 model 路由查表决定。
 *
 * 两条路由约定（本示例只用得到这两步）：
 *   1. 第一步产出一个 `run_code` 工具调用——PTC 执行器下顶层只容 run_code，
 *      真实模型也只能这么调；程序体来自 {@link programs} 里按 model 注册的文本。
 *   2. 第二步给最终文本回答，turn 正常收尾。
 *
 * 为什么值得多这一层：`workspace/changes` 的变更记录只在"真实 turn"里发生
 * （recorder 等的是带 turn 的 tool/result 与 agent/turn-stopping），手工补
 * 会话事件只能演形状、演不出时序。本文件让 S6 的归属断言跑在生产同一条路径上。
 *
 * 出题意图：证明「产物与变更的记录只在真实 turn 里发生」——记录器等的是带 turn 的
 *   tool/result 与 agent/turn-stopping，手工补事件演不出这个时序。
 * 知识点锚点：[K13] 变更记录只在真实 turn 里发生：等的是带 turn 的 tool/result 与 agent/turn-stopping
 *
 * @module dsh-jobs-demo/scripted-adapter
 */
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/**
 * 按 model 路由的程序队列。场景代码在跑 turn 前把每个 turn 的程序排进去，
 * 适配器在每次 turn 的工具步取走队首，作为 `run_code` 的参数发出去。
 */
export const programs = new Map<string, string[]>()

/** 同一次 boot 里每个 model 的 step 计数：一个 turn 两步（工具步 + 回答步）。 */
export class ScriptedDeliveryAdapter extends LlmAdapter {
  private readonly steps = new Map<string, number>()

  override providerInfo(provider: string) {
    return { id: provider, name: '脚本化（离线演示用）' }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const step = (this.steps.get(options.model) ?? 0) + 1
    this.steps.set(options.model, step)

    // 一个 turn 两步：奇数步是工具步（取队首程序），偶数步收尾成文本。
    if (step % 2 === 1) {
      // [K13] 变更记录只在真实 turn 里发生：recorder 等的是带 turn 的 tool/result 与
      // agent/turn-stopping——手工补会话事件只能演形状、演不出时序，所以这里跑真 turn。
      const code = programs.get(options.model)?.shift()
      if (code === undefined) {
        throw new Error(`scripted-adapter: model "${options.model}" 的程序队列已空（先 programs.set(...) 排队）`)
      }
      const callId = ToolCallId(`scripted-${options.model}`)
      const args = JSON.stringify({ code, description: `脚本化 turn：${options.model}` })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'run_code', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'run_code', arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 40 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    const text = '产物已声明，变更已记录。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 1100, outputTokens: 12 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'scripted-adapter'

export const inject = ['llm']

export function apply(ctx: Context): void {
  // registerAdapter 内部是 ctx.effect：fiber 销毁即回收，不需要手动 release。
  ctx.llm.registerAdapter(['lab-scripted'], new ScriptedDeliveryAdapter())
}
