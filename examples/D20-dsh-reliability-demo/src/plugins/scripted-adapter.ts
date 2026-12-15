/**
 * scripted-adapter —— 脚本化 LlmAdapter：三条可靠性策略的"故障源"。
 *
 * 与 D04/D05 的同名插件同一契约（`stream()` 产出原始 StreamChunk 协议），区别在
 * 目标：这里不演"provider 协议解析"，而是按 model 路由**注入可预期的故障序列**，让
 * llm-retry / tool-call-timeout-policy / compaction 三条策略在同一套真实装配里
 * 各自被触发一次。
 *
 * 路由（provider 固定 `lab-relay`，全部离线）：
 *   - `retry-ok`      第 1 次 RATE_LIMIT、第 2 次 TIMEOUT、第 3 次成功（2 次可重试 + 1 次成功）；
 *   - `retry-4xx`     每次都抛 HTTP_400（不在 retryableCodes 里 → 不重试）；
 *   - `timeout`       第 1 个 step 调 `hang_tool`，第 2 个 step 给最终回答；
 *   - `prune`         第 1 个 step 调 `big_output`（超大工具结果），第 2 个 step 回答；
 *   - `compact`       同 `prune`，但 turn 结束后由场景手动跑 `ctx.compaction.compactNow()`；
 *   - `image-overflow` 第 1 次抛 IMAGE_OFFLOAD_REQUIRED（要外置 2 张图），第 2 次成功。
 *
 * 故障用 `throw` 表达：LlmRuntime.stream() 会把抛出的 LlmError 规范化为终局
 * `error` finish（D04 的 README 记过这条契约），所以重试策略看到的是与真实
 * provider 失败同构的 `LlmFailure`。
 *
 * `providerRetryPolicy()` 是**路由自带**的重试策略（llm-retry 只执行策略，不拥有
 * 配置）；jitterRatio=0 让退避序列可断言：5ms → 10ms（指数 2^0、2^1）。
 *
 * `imageRequestPricing()` 让 token-meter 按"请求实际发送的表示"计价：未外置的图
 * 记 1600 视觉 token，外置后按占位文本计价（visualTokens=0）——image-offload 的
 * "压缩前后 token 数"就从这里来。
 *
 * 出题意图：把三条策略各自需要处理的那一次故障，做成**可预期的脚本**——重试要看到
 *   两种可重试码各一次与一次 4xx；超时要有工具肯挂住；压缩要有超大的工具结果与
 *   带图片的消息。故障用 throw 表达，重试策略看到的就是与真实 provider 同构的失败。
 * 知识点锚点：[K1] [K2]（编号见 README「0 知识点清单」）
 */
import { LlmAdapter, LlmError, ToolCallId, offloadedImageText, requestImageHandleText } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmImageRequestPricing,
  LlmResolvedModelInfo,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'

/** 每张未外置图片的视觉 token 价（虚构但固定的路由口径）。 */
export const IMAGE_VISUAL_TOKENS = 1600

/** 各 model 路由的调用次数，用于注入"第 N 次尝试"的脚本。 */
const calls = new Map<string, number>()

// [K1] 决定权在别处：重试策略由**路由自带**（providerRetryPolicy()），llm-retry 插件
// 自己没有任何配置——它只执行策略，把决定变成 llm/retry 与 llm/retry-started 两条事件。
// [K2] jitterRatio: 0 是刻意的：抖动会让退避序列无法断言，而退避序列正是这条策略
// 最值得看的东西（initialDelayMs × 2^(n-1) → 5ms → 10ms）。
/** 路由自带的重试策略：只重试两类瞬时故障，退避序列可精确断言。 */
const RETRY_POLICY: ResolvedRetryPolicy = Object.freeze({
  mode: 'normal' as const,
  maxRetries: 2,
  retryableCodes: Object.freeze(['RATE_LIMIT', 'TIMEOUT']),
  initialDelayMs: 5,
  maxDelayMs: 20,
  jitterRatio: 0,
})

/** 断言用的退避序列：retry=1 → 5ms，retry=2 → 10ms。 */
export const EXPECTED_BACKOFF_MS = [5, 10] as const

function summarizationText(): string {
  return [
    '## Primary Request and Intent',
    '- run the reliability demo',
    '',
    '## Key Technical Concepts',
    '- compaction checkpoint',
    '',
    '## Files and Code',
    '- (none)',
    '',
    '## Errors and Fixes',
    '- (none)',
    '',
    '## Pending Jobs',
    '- (none)',
    '',
    '## Current Work',
    '- compacting an earlier span of the conversation',
    '',
    '## Next Step',
    '- answer the user with the condensed context',
    '',
    '## Critical Context',
    '- (none)',
  ].join('\n')
}

export class ScriptedAdapter extends LlmAdapter {
  override providerInfo(provider: string) {
    return { id: provider, name: '脚本化故障注入（离线演示用）' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return RETRY_POLICY
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      // 容量给足：本示例不演 pressure 自动压缩，容量只影响它。
      context: { contextWindow: 128_000 },
      defaultMaxTokens: 4096,
    })
  }

  override imageRequestPricing(): LlmImageRequestPricing {
    return {
      priceImages: images => images.map(block => block.offloaded === true
        ? { visualTokens: 0, text: offloadedImageText(block.attachment) }
        : {
          visualTokens: IMAGE_VISUAL_TOKENS,
          text: requestImageHandleText(block.attachment, {
            width: block.attachment.width,
            height: block.attachment.height,
          }),
        }),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 压缩摘要是独立的辅助调用：purpose 由 summarizer 标注，与 turn 内请求区分开。
    if (options.purpose === 'compaction') {
      yield* textStream(summarizationText())
      return
    }

    const attempt = (calls.get(options.model) ?? 0) + 1
    calls.set(options.model, attempt)
    switch (options.model) {
      case 'retry-ok':
        if (attempt === 1) {
          throw new LlmError('scripted: provider rate limited the request', 'RATE_LIMIT', { status: 429 })
        }
        if (attempt === 2) {
          throw new LlmError('scripted: provider timed out', 'TIMEOUT')
        }
        yield* textStream(`第 ${attempt} 次尝试成功：前两次瞬时故障已被重试策略吸收。`)
        return
      case 'retry-4xx':
        throw new LlmError('scripted: request rejected by the provider', 'HTTP_400', { status: 400 })
      case 'timeout':
        yield* attempt === 1
          ? toolCallStream('call-hang', 'hang_tool', { label: '挂住直到超时' })
          : textStream('工具超时已被策略替换为 TOOL_TIMEOUT，本 step 正常收尾。')
        return
      case 'prune':
      case 'compact':
        yield* attempt === 1
          ? toolCallStream('call-big-output', 'big_output', { lines: 40 })
          : textStream('大工具结果已拿到，本 step 给出最终回答。')
        return
      case 'image-overflow':
        if (attempt === 1) {
          throw new LlmError(
            'scripted: request image budget exceeded',
            'IMAGE_OFFLOAD_REQUIRED',
            { offloadImages: 2 },
          )
        }
        yield* textStream(`第 ${attempt} 次尝试成功：图片已外置为占位文本。`)
        return
      default:
        yield* textStream('脚本化回答。')
    }
  }
}

function* textStream(text: string): Iterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 96, outputTokens: 24 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function* toolCallStream(id: string, name: string, args: unknown): Iterable<StreamChunk> {
  const callId = ToolCallId(`scripted-${id}`)
  const serialized = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: serialized }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: callId, name, arguments: serialized },
  }
  yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 18 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

export const name = 'scripted-adapter'
export const inject = ['llm']

export function apply(ctx: Context): void {
  // registerAdapter 内部是 ctx.effect：fiber 销毁即回收，不需要手动 release。
  ctx.llm.registerAdapter(['lab-relay'], new ScriptedAdapter())
}
