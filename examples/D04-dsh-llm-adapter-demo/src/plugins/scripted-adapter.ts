/**
 * scripted-adapter —— 脚本化 LlmAdapter：离线播种一条真实 turn。
 *
 * 与 dsh-session-demo 的同名插件同一契约（stream() 产出原始 StreamChunk 协议），
 * 这里只保留文本路由：每个 step 直接给最终回答，不调工具——本示例只需要
 * 一条可预测的离线流，供 llm/stream waterfall 环绕观察。
 *
 * 文件末尾的 name/inject/apply 是 cordis 插件形态：本文件在 cordis.patch.yml
 * 里声明为一行（初始禁用），S2 用行句柄的 disabled 开关临时启用/回收。
 *
 * 出题意图：给 S2 一条可预测的离线流——它要证明的是「waterfall 环绕的是真实流」，
 *   所以这 5 帧必须由适配器自己 yield 出来，而不是运行时补的。
 * 知识点锚点：[K10] 自写适配器是插件形态（编号见 README「0 知识点清单」）
 */
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'

export class ScriptedAdapter extends LlmAdapter {
  override providerInfo(provider: string) {
    return { id: provider, name: '脚本化（离线演示用）' }
  }

  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    const text = '已记录。这条回答由脚本化适配器产出，用于跨会话引用演示。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 32, outputTokens: 24 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'scripted-adapter'
export const inject = ['llm']

export function apply(ctx: Context): void {
  // [K10] 自写适配器是插件形态：文件末尾的 name/inject/apply 三件套就是 cordis 插件的
  // 契约，apply() 里 registerAdapter 内部走 ctx.effect——fiber 销毁即回收，
  // 所以「禁用 patch 行」能真的把路由从发现面里摘掉。
  // registerAdapter 内部是 ctx.effect：不需要手动 release，fiber 销毁即回收。
  ctx.llm.registerAdapter(['lab-scripted'], new ScriptedAdapter())
}