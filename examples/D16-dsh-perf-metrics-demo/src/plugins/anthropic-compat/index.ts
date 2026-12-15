/**
 * Anthropic Messages 兼容适配器 —— dsh-lab 的自写 provider（D04-dsh-llm-adapter-demo、
 * D15-dsh-chat-demo 与 D16-dsh-perf-metrics-demo 各持一份同源副本——完全独立的代价）。
 *
 * 自写 provider（0.3.0-rc.2 的 `LlmAdapter` API）：官方只发布了 DeepSeek 原生路由
 * 与 pi-ai 多路由转发，没有任何直接讲 Anthropic Messages + SSE 协议的适配器；
 * 而 MiniMax、Fuyao 这类 Anthropic 兼容网关在企业内很常见，亲手写一遍才能真正
 * 理解“模型接入层”这条接缝。
 *
 * 契约要点（rc.3 核实）：
 *
 *   1. 工具结果是独立的 `role: 'tool'` 消息（`ToolResultMessage`）。序列化时要把
 *      它们折叠回 Anthropic 的 `tool_result` content block（放进前一条 user 消息）。
 *   2. `attributionHeaders()` 必须出现在每个 provider 请求上（User-Agent 归属），
 *      否则官方诊断链路会失去来源。
 *   3. `providerInfo()` / `listModels(provider)` / `resolveModel(provider, model)` 让路由
 *      能被选择器和 GUI 发现；resolveModel 返回 {provider, id, name, defaultMaxTokens?}。
 *   4. `purpose` 标记（compaction / session-title）用于辅助调用，可映射成模型不可见
 *      的传输元数据——这里显式忽略，但不当成错误。
 *   5. 凭据解析用 `credentialRef(name)`（品牌化字符串），resolve 返回 {value, source}。
 */
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError, ToolCallId, attributionHeaders } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  Message,
  ReplayEnvelope,
  StreamChunk,
  TokenUsage,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

export const name = 'llm-anthropic-compat'
export const inject = ['llm']

/** 配置：路由名 + 端点 + 凭据引用（都能被环境变量覆盖）。 */
export interface Config {
  /** 注册到 llm 服务的路由名。 */
  provider: string
  /** Anthropic 兼容网关的基地址（不含 `/v1/messages`）。 */
  baseURL: string
  /** 凭据引用名，由 credentials 服务或启动环境解析。 */
  apiKeyEnv: string
  /** 该路由的默认模型。 */
  model: string
  /** 备用模型列表，供选择器展示。 */
  models: string[]
  /** 单次请求的输出上限默认值。 */
  maxTokens: number
  /** 请求头携带的 anthropic-version。 */
  anthropicVersion: string
  /** 供应商风格：MiniMax 要求回放 thinking 签名，Fuyao 允许省略无签名 thinking。 */
  vendor: 'minimax' | 'fuyao'
}

export const Config: z<Config> = z.object({
  provider: z.string().default('anthropic-compat'),
  baseURL: z.string().default('https://api.minimaxi.com/anthropic'),
  apiKeyEnv: z.string().default('LLM_API_KEY'),
  model: z.string().default('MiniMax-M3'),
  models: z.array(z.string()).default(['MiniMax-M3']),
  maxTokens: z.natural().default(8192),
  anthropicVersion: z.string().default('2023-06-01'),
  vendor: z.union(['minimax', 'fuyao'] as const).default('minimax'),
})

/** Anthropic stop_reason → dsh finish reason（只映射成功档位）。 */
const FINISH_REASON: Record<string, 'stop' | 'max-tokens' | 'tool-calls'> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'max-tokens',
  tool_use: 'tool-calls',
}

/**
 * 逐行解析 SSE 的 data 字段。
 *
 * EOF 时也消费最后一个没有换行的事件；畸形 JSON 视为协议错误直接抛出——静默丢弃
 * 会把"半个回答"标成成功。
 */
export async function* parseSseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder()
  let buffer = ''

  const parseLine = (raw: string): any => {
    const line = raw.trimEnd()
    if (!line.startsWith('data:')) return undefined
    const data = line.slice(5).trim()
    if (!data) return undefined
    if (data === '[DONE]') return { type: '__done' }
    try {
      return JSON.parse(data)
    } catch (error) {
      throw new LlmError('anthropic-compat: SSE data 不是合法 JSON', 'MALFORMED_RESPONSE', { cause: error })
    }
  }

  const drain = function* (final: boolean) {
    let eol = buffer.indexOf('\n')
    while (eol >= 0) {
      const event = parseLine(buffer.slice(0, eol))
      buffer = buffer.slice(eol + 1)
      if (event !== undefined) yield event
      eol = buffer.indexOf('\n')
    }
    if (final && buffer.length > 0) {
      const event = parseLine(buffer)
      buffer = ''
      if (event !== undefined) yield event
    }
  }

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    yield* drain(false)
  }
  buffer += decoder.decode()
  yield* drain(true)
}

interface ReplayBlock {
  type: 'text' | 'thinking' | 'tool_use'
  signature?: string
}

interface ActiveText {
  kind: 'text'
  text: string
}

interface ActiveReasoning {
  kind: 'reasoning'
  text: string
  signature: string
}

interface ActiveToolCall {
  kind: 'tool-call'
  id: ReturnType<typeof ToolCallId>
  name: string
  arguments: string
}

type ActiveBlock = ActiveText | ActiveReasoning | ActiveToolCall

function parseToolArguments(raw: string, toolName: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError('工具参数必须是 JSON object')
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new LlmError(`anthropic-compat: 工具 "${toolName}" 的 arguments 不是合法 JSON object`, 'MALFORMED_RESPONSE', {
      cause: error,
    })
  }
}

function replayBlocks(message: Message): readonly ReplayBlock[] {
  if (message.role !== 'assistant') return []
  const replay = message.source.replayState
  if (!replay || typeof replay !== 'object') return []
  const blocks = (replay as { blocks?: unknown }).blocks
  return Array.isArray(blocks) ? (blocks as ReplayBlock[]) : []
}

/** tool 角色消息的 content → Anthropic `tool_result` 的内层 content。 */
function toAnthropicNestedBlock(block: ContentBlock): Record<string, unknown> {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'image':
      throw new LlmError('anthropic-compat: 当前适配器未装配附件读取能力，不能发送 image block', 'INVALID_RESPONSE')
    default:
      throw new LlmError(`anthropic-compat: tool_result 内不支持 ${JSON.stringify(block.type)} block`, 'INVALID_RESPONSE')
  }
}

/**
 * 把 dsh 的消息序列切成 Anthropic 的 `system` + `messages`。
 *
 * 三件事必须一起做，否则真实链路会在第一个 step 就 finish 成 error：
 *   1. `GenerateOptions.system`（一次性调用方传入）进顶层 system；
 *   2. `role: 'system'` 消息的 text block 也进顶层 system（Anthropic 只接受顶层 system）；
 *   3. `role: 'tool'` 消息折叠成 **前一条 user 消息**里的 `tool_result` block ——
 *      Anthropic 要求 tool_result 出现在 user 角色里，且要跟对应的 tool_use 相邻。
 */
export function splitSystem(options: GenerateOptions): {
  system: Array<{ type: 'text'; text: string }>
  messages: Message[]
} {
  const system: Array<{ type: 'text'; text: string }> = []
  if (options.system) system.push({ type: 'text', text: options.system })
  const messages: Message[] = []
  for (const raw of options.messages) {
    const message = raw as Message
    if (message.role !== 'system') {
      messages.push(message)
      continue
    }
    for (const block of message.content) {
      if (block.type !== 'text') {
        throw new LlmError(
          `anthropic-compat: system 消息只支持 text block，收到 ${JSON.stringify(block.type)}`,
          'INVALID_RESPONSE',
        )
      }
      if (block.text) system.push({ type: 'text', text: block.text })
    }
  }
  return { system, messages }
}

/** dsh provider-neutral 消息 → Anthropic Messages API 的单个 message。 */
function toAnthropicMessage(
  message: Message,
  vendor: Config['vendor'],
  callIds: Map<string, ToolCallId>,
): Record<string, unknown> {
  if (message.role === 'system') {
    throw new LlmError('anthropic-compat: system 消息必须通过 GenerateOptions.system 传入', 'MALFORMED_RESPONSE')
  }

  // tool 角色：折叠成 tool_result。
  if (message.role === 'tool') {
    // 调用方已经把 tool 消息分组成一条 user 消息（见 toAnthropicMessages），
    // 这里只负责单块投影。
    return {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: String(message.toolCallId),
          content: message.content.map(toAnthropicNestedBlock),
          ...(message.isError === undefined ? {} : { is_error: message.isError }),
        },
      ],
    }
  }

  const replay = replayBlocks(message)
  const content: Array<Record<string, unknown>> = []
  const hasReplayableSibling = message.content.some((block) => block.type !== 'reasoning')

  message.content.forEach((block, index) => {
    switch (block.type) {
      case 'text':
        content.push({ type: 'text', text: block.text })
        break
      case 'reasoning': {
        const metadata = replay[index]
        if (metadata?.type === 'thinking' && metadata.signature) {
          content.push({ type: 'thinking', thinking: block.text, signature: metadata.signature })
          break
        }
        // Fuyao 的工具调用响应可能带无 signature 的 thinking；
        // 同一消息里还有 text/tool-call 可回放时省略它，绝不把思维伪装成正文。
        if (vendor === 'fuyao' && hasReplayableSibling) break
        throw new LlmError(`${vendor}: 无法回放缺少 Anthropic signature 的 reasoning block`, 'MALFORMED_RESPONSE')
      }
      case 'tool-call': {
        callIds.set(String(block.id), block.id)
        content.push({
          type: 'tool_use',
          id: String(block.id),
          name: block.name,
          input: parseToolArguments(block.arguments, block.name),
        })
        break
      }
      case 'image':
        throw new LlmError('anthropic-compat: 当前适配器未装配附件读取能力，不能发送 image block', 'INVALID_RESPONSE')
      case 'file':
      case 'tool-addition':
      case 'tool-removal':
        // 这些是装配侧的元数据块，provider 不可见。
        break
      default:
        throw new LlmError(`anthropic-compat: 不支持的消息块 ${(block as ContentBlock).type}`, 'INVALID_RESPONSE')
    }
  })

  if (content.length === 0) return { role: message.role, content: [{ type: 'text', text: '' }] }
  return { role: message.role, content }
}

/**
 * 批量投影：把连续的 tool 消息合并进同一条 user 消息。
 *
 * Anthropic 的硬性要求：一个 assistant 消息里的所有 tool_use，必须在**紧随其后的
 * 一条** user 消息里全部得到 tool_result。dsh 的序列是 assistant → tool → tool →
 * tool → user（每个结果一条消息），所以这里按"连续 tool 段"聚合成一条 user。
 */
export function toAnthropicMessages(messages: readonly Message[], vendor: Config['vendor']): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const callIds = new Map<string, ToolCallId>()
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role === 'tool') {
      const blocks: Array<Record<string, unknown>> = []
      while (index < messages.length && messages[index]!.role === 'tool') {
        const current = messages[index] as Extract<Message, { role: 'tool' }>
        blocks.push({
          type: 'tool_result',
          tool_use_id: String(current.toolCallId),
          content: current.content.map(toAnthropicNestedBlock),
          ...(current.isError === undefined ? {} : { is_error: current.isError }),
        })
        index += 1
      }
      index -= 1
      out.push({ role: 'user', content: blocks })
      continue
    }
    out.push(toAnthropicMessage(message, vendor, callIds))
  }
  return out
}

export function toAnthropicTool(tool: ToolSchema): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }
}

export function tokenUsage(
  inputTotal: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  cacheReported = false,
): TokenUsage {
  return {
    inputTokens: Math.max(0, inputTotal - cacheReadTokens - cacheWriteTokens),
    outputTokens,
    // 端点报过 cache 桶时，缺失的桶按 Anthropic 协议是实测 0，补齐转发；
    // 从未报过 cache 的端点保持省略（不替它声明 0）。
    ...(cacheReadTokens > 0 || cacheReported ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 || cacheReported ? { cacheWriteTokens } : {}),
  }
}

/** Anthropic Messages 适配器本体。 */
class AnthropicCompatAdapter extends LlmAdapter {
  // 注意：Node 的原生 type-stripping 只删类型、不做转换，因此不能用 TS 的
  // "constructor parameter property"（`constructor(private readonly x)`）写法。
  private readonly config: Config
  private readonly resolveApiKey: () => Promise<string>

  constructor(config: Config, resolveApiKey: () => Promise<string>) {
    super()
    this.config = config
    this.resolveApiKey = resolveApiKey
  }

  override providerInfo(provider: string) {
    return { id: provider, name: `Anthropic-compatible (${this.config.vendor})` }
  }

  override async listModels(_provider: string): Promise<readonly { id: string; name: string; provider: string }[]> {
    const ids = this.config.models.length > 0 ? this.config.models : [this.config.model]
    return ids.map((id) => ({ id, name: id, provider: this.config.provider }))
  }

  override async resolveModel(provider: string, model: string) {
    // rc.3 的 LlmResolvedModelInfo 形状：provider/id/name（不再有 capabilities 字段）；
    // defaultMaxTokens 是调用方省略输出上限时的适配器默认值。
    return {
      provider,
      id: model,
      name: model,
      defaultMaxTokens: this.config.maxTokens,
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.reasoningEffort !== undefined) {
      // 该网关没有与 dsh 不透明 reasoning effort 对应的档位；fail loud，
      // 避免调用方以为这个选项已经生效。
      throw new LlmError(
        `anthropic-compat: 不支持 reasoningEffort=${JSON.stringify(options.reasoningEffort)}`,
        'MODEL_UNSUPPORTED',
      )
    }

    const apiKey = await this.resolveApiKey()
    const model = options.model || this.config.model
    const { system, messages } = splitSystem(options)
    const maxTokens = options.maxTokens ?? this.config.maxTokens

    const response = await fetch(`${this.config.baseURL.replace(/\/$/, '')}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': this.config.anthropicVersion,
        // 0.2.1 契约：每个 provider 请求都必须带归属头。
        ...attributionHeaders(),
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        stream: true,
        ...(system.length > 0 ? { system } : {}),
        ...(options.tools?.length ? { tools: options.tools.map(toAnthropicTool) } : {}),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.stop?.length ? { stop_sequences: options.stop } : {}),
        messages: toAnthropicMessages(messages, this.config.vendor),
      }),
      signal: options.signal ?? null,
    })

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '')
      throw new LlmError(
        `anthropic-compat: HTTP ${response.status} ${detail.slice(0, 300)}`,
        response.status === 401 || response.status === 403 ? 'AUTH' : `HTTP_${response.status}`,
      )
    }

    let inputTotal = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let cacheReported = false
    let stopReason = 'end_turn'
    let terminal = false
    let responseId: string | undefined
    let responseModel: string | undefined
    const active = new Map<number, ActiveBlock>()
    const replay: ReplayBlock[] = []

    for await (const evt of parseSseData(response.body as unknown as AsyncIterable<Uint8Array>)) {
      if (evt.type === '__done') {
        terminal = true
        break
      }
      switch (evt.type) {
        case 'message_start': {
          responseId = evt.message?.id
          responseModel = evt.message?.model
          const usage = evt.message?.usage ?? {}
          inputTotal = usage.input_tokens ?? inputTotal
          outputTokens = usage.output_tokens ?? outputTokens
          cacheReadTokens = usage.cache_read_input_tokens ?? cacheReadTokens
          cacheWriteTokens = usage.cache_creation_input_tokens ?? cacheWriteTokens
          if (usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined) cacheReported = true
          break
        }
        case 'content_block_start': {
          const index = evt.index
          const block = evt.content_block ?? {}
          if (block.type === 'text') {
            const text = block.text ?? ''
            active.set(index, { kind: 'text', text })
            yield { type: 'block-start', index, blockType: 'text' }
            if (text) yield { type: 'text-delta', index, text }
          } else if (block.type === 'thinking') {
            const text = block.thinking ?? ''
            active.set(index, { kind: 'reasoning', text, signature: block.signature ?? '' })
            yield { type: 'block-start', index, blockType: 'reasoning' }
            if (text) yield { type: 'reasoning-delta', index, text }
          } else if (block.type === 'tool_use') {
            const id = ToolCallId(String(block.id))
            const initial = block.input && Object.keys(block.input).length > 0 ? JSON.stringify(block.input) : ''
            active.set(index, { kind: 'tool-call', id, name: String(block.name), arguments: initial })
            yield { type: 'block-start', index, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index, id, name: String(block.name), argumentsDelta: initial }
          } else {
            throw new LlmError(
              `anthropic-compat: 不支持 Anthropic content block ${JSON.stringify(block.type)}`,
              'INVALID_RESPONSE',
            )
          }
          break
        }
        case 'content_block_delta': {
          const current = active.get(evt.index)
          if (!current) throw new LlmError(`anthropic-compat: 收到未知 block ${evt.index} 的 delta`, 'MALFORMED_RESPONSE')
          const delta = evt.delta ?? {}
          if (current.kind === 'text' && delta.type === 'text_delta') {
            const text = delta.text ?? ''
            current.text += text
            if (text) yield { type: 'text-delta', index: evt.index, text }
          } else if (current.kind === 'reasoning' && delta.type === 'thinking_delta') {
            const text = delta.thinking ?? ''
            current.text += text
            if (text) yield { type: 'reasoning-delta', index: evt.index, text }
          } else if (current.kind === 'reasoning' && delta.type === 'signature_delta') {
            current.signature += delta.signature ?? ''
          } else if (current.kind === 'tool-call' && delta.type === 'input_json_delta') {
            const fragment = delta.partial_json ?? ''
            current.arguments += fragment
            if (fragment) {
              yield { type: 'tool-call-delta', index: evt.index, id: current.id, argumentsDelta: fragment }
            }
          } else {
            throw new LlmError(
              `anthropic-compat: ${current.kind} block 收到不兼容 delta ${JSON.stringify(delta.type)}`,
              'MALFORMED_RESPONSE',
            )
          }
          break
        }
        case 'content_block_stop': {
          const current = active.get(evt.index)
          if (!current) throw new LlmError(`anthropic-compat: 收到未知 block ${evt.index} 的 stop`, 'MALFORMED_RESPONSE')
          active.delete(evt.index)
          if (current.kind === 'text') {
            yield { type: 'block-end', index: evt.index, block: { type: 'text', text: current.text } }
            replay.push({ type: 'text' })
          } else if (current.kind === 'reasoning') {
            yield { type: 'block-end', index: evt.index, block: { type: 'reasoning', text: current.text } }
            replay.push({ type: 'thinking', ...(current.signature ? { signature: current.signature } : {}) })
          } else {
            const argumentsRaw = current.arguments || '{}'
            parseToolArguments(argumentsRaw, current.name)
            yield {
              type: 'block-end',
              index: evt.index,
              block: { type: 'tool-call', id: current.id, name: current.name, arguments: argumentsRaw },
            }
            replay.push({ type: 'tool_use' })
          }
          break
        }
        case 'message_delta': {
          stopReason = evt.delta?.stop_reason ?? stopReason
          const usage = evt.usage ?? {}
          // 有的端点（如 MiniMax 官方）把最终 usage 整体报在这里，
          // message_start 反而全 0——input 与 cache 桶同样要读，只读 output 会丢上报。
          inputTotal = usage.input_tokens ?? inputTotal
          outputTokens = usage.output_tokens ?? outputTokens
          cacheReadTokens = usage.cache_read_input_tokens ?? cacheReadTokens
          cacheWriteTokens = usage.cache_creation_input_tokens ?? cacheWriteTokens
          if (usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined) cacheReported = true
          break
        }
        case 'message_stop':
          terminal = true
          break
        case 'ping':
          break
        case 'error':
          throw new LlmError(`anthropic-compat: 带内错误 ${JSON.stringify(evt.error ?? evt)}`, 'INVALID_RESPONSE')
        default:
          // 未知事件类型一律忽略：网关经常追加私有事件。
          break
      }
      if (terminal) break
    }

    if (!terminal) throw new LlmError('anthropic-compat: 流在 message_stop 之前结束', 'MALFORMED_RESPONSE')
    if (active.size > 0) throw new LlmError('anthropic-compat: 流在 content_block_stop 之前结束', 'MALFORMED_RESPONSE')

    yield { type: 'usage', usage: tokenUsage(inputTotal, outputTokens, cacheReadTokens, cacheWriteTokens, cacheReported) }

    const kind = FINISH_REASON[stopReason] ?? 'stop'
    const replayState: ReplayEnvelope = { response: { id: responseId, model: responseModel, stopReason }, blocks: replay }
    yield {
      type: 'finish',
      reason: kind === 'max-tokens' ? { kind: 'max-tokens' } : kind === 'tool-calls' ? { kind: 'tool-calls' } : { kind: 'stop' },
      replayState,
    }
  }
}

/**
 * 挂载适配器：注册路由，并把凭据解析放在**每次请求**里做。
 *
 * 凭据缺失时不在启动期抛错——那样连 `dsh-lab sessions` / `dsh-lab traj`（纯本地
 * 读）都会失败。真正调用模型时才报 MISSING_CREDENTIAL，并且报错信息告诉用户设哪个
 * 环境变量（fail loud，不静默降级）。
 */
export function apply(ctx: Context, config: Config): void {
  // 环境变量优先于 yaml：方便切网关而不改装配清单。
  const resolved: Config = {
    ...config,
    provider: process.env.DSH_MODEL_PROVIDER ?? config.provider,
    baseURL: process.env.LLM_BASE_URL ?? config.baseURL,
    model: process.env.LLM_MODEL ?? config.model,
    vendor:
      (process.env.LLM_VENDOR ?? '').toLowerCase() === 'fuyao'
        ? 'fuyao'
        : (process.env.LLM_VENDOR ?? '').toLowerCase() === 'minimax'
          ? 'minimax'
          : config.vendor,
  }
  if (resolved.vendor === 'fuyao' && !resolved.baseURL) {
    throw new Error('anthropic-compat: vendor=fuyao 时必须配置 baseURL（LLM_BASE_URL）')
  }

  const resolveApiKey = async (): Promise<string> => {
    const ref = resolved.apiKeyEnv
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      // rc.3：CredentialRef 是品牌化字符串（credentialRef(name)），
      // resolve 返回 {value, source} | undefined。
      const hit = await credentials.resolve(credentialRef(ref))
      if (hit !== undefined && hit.value.length > 0) return hit.value
    }
    const ambient = process.env[ref]
    if (ambient !== undefined && ambient.length > 0) return ambient
    throw new LlmError(
      `llm-anthropic-compat: 缺少 ${ref}；导出 ${ref}（或写进本目录 .env）后再调用模型；` +
        `只跑无 key 路径（pnpm run mechanism）不需要 key`,
      'MISSING_CREDENTIAL',
    )
  }

  const adapter = new AnthropicCompatAdapter(resolved, resolveApiKey)
  ctx.llm.registerAdapter([resolved.provider], adapter)
}
