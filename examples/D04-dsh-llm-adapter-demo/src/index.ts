/**
 * dsh-llm-adapter-demo —— 模型接入层这条接缝，四个场景：
 *   S1 路由与模型目录：providerInfo / listModels / resolveModel 的发现面；
 *   S2 llm/stream waterfall：环绕每次模型调用的观察/改写缝（脚本化适配器，离线）；
 *   S3 合成 SSE 端到端：stub fetch 喂真实适配器，验证 Anthropic SSE → chunk 的解析与映射（离线）；
 *   S4 真实调用：需要 LLM_API_KEY（本目录 .env），缺 key 明确失败（fail loud）。
 * 关键认识：ctx.llm.stream() 是唯一入口，适配器把 provider 线协议解析并映射成 chunk 协议，
 * llm/stream waterfall 环绕它——换网关只改配置，不改管线。
 * 两个自写适配器都在 cordis.patch.yml 里声明；脚本化行初始禁用，S2 用开关临时启用。
 * 机制路径（--mechanism）跑 S1–S3，全程离线；Node 与 Bun 双运行时。
 *
 * 出题意图：模型接入层只有三件东西——适配器的发现面、`llm/stream` waterfall 的环绕/拦截、
 *   凭据的机会主义消费。本篇让学习者看到「换网关只改配置，不改管线」：先看发现面长什么样，
 *   再用脚本化适配器把 waterfall 的两种用法跑出来，最后用一段合成 SSE 把「解析与映射」
 *   整条链路离线验完——真实调用只是最后一段，不该是唯一的验证方式。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K1] 适配器发现面 ｜ [K2] 声明式装配也能做运行时开关 ｜ [K3] waterfall 的两种用法 ｜
 *   [K4] chunk 是协议帧不是文本段 ｜ [K5] 解析与映射可离线验证 ｜ [K6] 全局状态要还原 ｜
 *   [K7] 缺 key 要 fail loud ｜ [K8] 时延四项在消费侧采样 ｜ [K9] .env 不覆盖进程变量 ｜
 *   [K10] 自写适配器是插件形态
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { loadDotEnv } from './env.ts'

loadDotEnv()

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')
const MECHANISM_ONLY = process.argv.includes('--mechanism')

const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

const ctx = await boot(
  'dsh-llm-adapter-demo', CONFIG,
  loadOverlayPatches('dsh-llm-adapter-demo', PATCH),
  undefined, BASE_URL,
)

function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}

// [K4] chunk 是协议帧，不是文本段：一次模型调用会吐出 block-start / text-delta /
// block-end / usage / finish 五种帧，正文只装在 text-delta 里——计数器数的是帧数。
/** 一行描述一个 StreamChunk：S2 逐帧对账用，落到 runtime/out-*.txt 里。 */
function describeChunk(chunk: StreamChunk): string {
  switch (chunk.type) {
    case 'block-start': return `block-start index=${chunk.index} blockType=${chunk.blockType}`
    case 'text-delta': return `text-delta index=${chunk.index} text=${JSON.stringify(chunk.text)}（${chunk.text.length} 字符）`
    case 'reasoning-delta': return `reasoning-delta index=${chunk.index}（${chunk.text.length} 字符）`
    case 'tool-call-delta': return `tool-call-delta index=${chunk.index} 参数增量 ${chunk.argumentsDelta.length} 字符`
    case 'block-end': return `block-end index=${chunk.index} blockType=${chunk.block.type}`
    case 'usage': return `usage ${chunk.usage.inputTokens ?? '?'} in / ${chunk.usage.outputTokens ?? '?'} out`
    case 'finish': return `finish reason=${chunk.reason.kind}`
    default: return `type=${String((chunk as StreamChunk).type)}`
  }
}

// [K2] 声明式装配也能做运行时开关：patch 清单里声明的行，按 options.id 找行句柄，
// 场景只做 disabled 开关，挂载与回收都交给 loader——代码里没有一处 ctx.plugin()。
async function setScripted(ctx: Context, enabled: boolean): Promise<void> {
  const entry = [...ctx.loader.entries()].find(row => row.options.id === 'scripted-adapter')
  if (!entry) throw new Error('cordis.patch.yml 里没有 id=scripted-adapter 的行')
  await entry.update({ disabled: !enabled })
  await ctx.loader.await()
}

// S2/S3/S4 共用同一条用户消息：自包含、答案可核对，且足够长，S4 的时延四项才有 ITL 样本。
const question = '用中文写一段约 100 字的短文：介绍一下水循环。'
const userMessage = { role: 'user' as const, content: [{ type: 'text' as const, text: question }] }

// ── S1：路由与模型目录——发现面 ────────────────────────────────────────────
// [K1] 发现面是「适配器可选覆写 + 服务端可查询」的一对：LlmAdapter 只要求实现
// stream()，providerInfo / listModels / resolveModel 都能覆写；服务端对应
// ctx.llm.listProviders() / listModels(provider) / resolveModelInfo(provider, model)。
console.log('\n=== S1 路由与模型目录 ===')
{
  const providers = ctx.llm.listProviders()
  console.log(`已注册路由：${providers.map(p => p.id).join(', ')}`)
  assert(providers.some(p => p.id === 'anthropic-compat'), '自写路由应当注册成功')

  const models = await ctx.llm.listModels('anthropic-compat')
  console.log(`模型目录：${models.map(m => m.id).join(', ')}`)
  assert(models.length > 0, '适配器应当公开模型目录')

  const info = await ctx.llm.resolveModelInfo('anthropic-compat', models[0].id)
  console.log(`resolveModelInfo：id=${info.id}，defaultMaxTokens=${info.defaultMaxTokens ?? '(未声明)'}`)
  assert(info.id === models[0].id && info.provider === 'anthropic-compat', '模型元数据形状不符')
}

// ── S2：llm/stream waterfall——环绕每次模型调用 ────────────────────────────
console.log('\n=== S2 llm/stream waterfall ===')
await setScripted(ctx, true)
{
  let seen = 0
  let chunks = 0
  const kinds: string[] = []
  // [K3] waterfall 的两种用法：拿 next() 的流再包一层＝观察/改写；
  // 不调 next() 直接返回自己的流＝拦截（短路掉上游）。本场景用前者计数。
  const off = ctx.on('llm/stream', (options, next) => {
    seen += 1
    console.log(`llm/stream 命中：provider=${String(options.provider)} model=${String(options.model)}`)
    const upstream = next()
    return (async function* () {
      for await (const chunk of upstream) {
        chunks += 1
        kinds.push(chunk.type)
        // 逐帧打印：这 5 行就是计数器实际经手的东西。
        console.log(`  经手 ${chunks}：${describeChunk(chunk)}`)
        yield chunk
      }
    })()
  })

  const texts: string[] = []
  for await (const chunk of ctx.llm.stream({ provider: 'lab-scripted', model: 'seed', messages: [userMessage] })) {
    if (chunk.type === 'text-delta') texts.push(chunk.text)
  }
  off()
  const text = texts.join('')
  console.log(`waterfall 命中 ${seen} 次，经手 ${chunks} 个 chunk，文本长度=${text.length}`)
  assert(seen === 1 && chunks === 5 && text.length > 0, 'waterfall 应当环绕真实流')
  // 5 帧的形状与顺序：开块 → 正文（整段一次给）→ 收块 → 用量 → 结束。
  assert(kinds.join(',') === 'block-start,text-delta,block-end,usage,finish', `chunk 序列不符：${kinds.join(',')}`)
}
await setScripted(ctx, false)

// ── S3：合成 SSE 端到端——stub fetch 喂真实适配器 ──────────────────────────
console.log('\n=== S3 合成 SSE 端到端（离线）===')
{
  // 一段合法的 Anthropic Messages SSE：message_start → text block → delta×2 →
  // block_stop → message_delta(end_turn) → message_stop。
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_stub","model":"stub-model","usage":{"input_tokens":12,"output_tokens":0}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好，"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"护栏。"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n')

  // 先存下运行时自带的全局 fetch，finally 里换回来：改的是进程级全局，不还原会污染后面的 S4。
  const originalFetch = globalThis.fetch
  let wireUrl = ''
  let wireHeaders: Record<string, string> = {}
  // 把全局 fetch 换成自己的实现，让适配器「以为」在发真实请求：S3 全程离线，不碰网络。
  // 给 TS 新手的五点：
  //  1) globalThis / fetch / Response 都是运行时自带的，不用 import——globalThis 是语言内建的「全局对象」。
  //  2) `RequestInfo | URL`、`RequestInit` 是类型标注：只在编译期存在，运行时被擦掉，不做任何校验。
  //  3) 这些类型名来自 TS 的 DOM lib：tsconfig 没写 lib，target ES2023 默认用 lib.es2023.full，它引用了 dom。
  //  4) `init?: RequestInit` 的 `?` 表示第二个参数可省略，所以下面要用 `init?.headers ?? {}` 兜底。
  //  5) 末尾 `as typeof fetch` 是类型断言（运行时零开销）：不写它，TS 会因参数/返回类型不完全一致而报错。
  // 另外必须写 `globalThis.fetch = …`：裸写 `fetch = …` 会被 TS 拒绝（TS2630「fetch 是函数声明」）。
  // [K5] 解析与映射可以完全离线验证：把进程级 globalThis.fetch 换成 stub，
  // 喂一段手工构造的 Anthropic SSE，真实适配器照常走完请求构造 → SSE 解析 →
  // 事件状态机 → chunk 序列，场景代码只负责从产物里取值。
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    wireUrl = String(input) // 记录 URL：S3 后面断言端点必须是 /v1/messages
    // `?.` 可选链防 undefined，`?? {}` 兜底空对象；`as` 只告诉 TS「这是字符串字典」，运行时什么都不做
    wireHeaders = (init?.headers ?? {}) as Record<string, string>
    // 伪造 HTTP 响应：200 + text/event-stream，正文就是上面手工拼的 SSE 文本
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  // 合成路径也需要一个 key 形状的值（只验证适配器的解析链路，不发真实请求）。
  const originalKey = process.env.LLM_API_KEY
  process.env.LLM_API_KEY = 'stub-key-offline'

  try {
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'anthropic-compat', model: 'stub-model', messages: [userMessage], maxTokens: 64,
    })) {
      chunks.push(chunk)
    }
    // 下面三行只是「取值」：SSE → chunk 的解析与映射已经在适配器内部（parseSseData + 事件状态机）做完，
    // 场景代码在这里把序列里关心的三项拎出来，作为断言口径。
    const text = chunks.filter(c => c.type === 'text-delta').map(c => (c as { text: string }).text).join('')
    const finish = chunks.find(c => c.type === 'finish') as { reason: { kind: string } } | undefined
    const usage = chunks.find(c => c.type === 'usage') as { usage: { inputTokens: number; outputTokens: number } } | undefined
    console.log(`线协议端点：${wireUrl}`)
    console.log(`归属头在场：${Object.keys(wireHeaders).some(k => k.toLowerCase() === 'user-agent')}，x-api-key 在场=${'x-api-key' in wireHeaders}`)
    // 这行不是协议转换，是把上面取到的三个值打出来：值本身是适配器的产物，动作只是取值/汇总。
    console.log(`chunk 取值：text=${text}，finish=${finish?.reason.kind}，usage=${usage?.usage.inputTokens} in / ${usage?.usage.outputTokens} out`)
    assert(wireUrl.endsWith('/v1/messages'), '应当请求 Anthropic Messages 端点')
    assert(text === '你好，护栏。' && finish?.reason.kind === 'stop', 'SSE → chunk 映射不符')
    assert(usage?.usage.inputTokens === 12 && usage.usage.outputTokens === 7, '用量应当从 SSE 事件累计')
    assert(Object.keys(wireHeaders).some(k => k.toLowerCase() === 'user-agent'), '每个请求必须带归属头')
  } finally {
    // [K6] 全局状态必须还原：stub 的 fetch 与伪造的 key 都是进程级的，
    // 不还原就会漏给后面的 S4 真实调用（那正是「看起来好好的突然失败」的来源）。
    globalThis.fetch = originalFetch // 还原，别让 stub 漏给 S4 的真实调用
    if (originalKey === undefined) delete process.env.LLM_API_KEY
    else process.env.LLM_API_KEY = originalKey
  }
}

// ── S4：真实调用——需要 key，缺 key 明确失败 ───────────────────────────────
if (MECHANISM_ONLY) {
  console.log('\n=== S4 真实调用：--mechanism 跳过（机制路径不需要 key）===')
} else {
  console.log('\n=== S4 真实调用 ===')
  // [K7] 缺 key 要 fail loud：S4 要发起真实请求，缺 key 就在发请求之前抛带指引的错，
  // 绝不静默跳过——「跳过」会让人以为链路通了，其实什么都没验。
  const key = process.env.LLM_API_KEY
  if (key === undefined || key === '') {
    throw new Error(
      '缺少 LLM_API_KEY：S4 要发起真实的 provider 请求。复制 .env.example 为 .env 并填入 key 后重跑；' +
      '只跑机制路径请用 pnpm run mechanism（不需要 key）。',
    )
  }
  const provider = process.env.DSH_MODEL_PROVIDER ?? 'anthropic-compat'
  const model = process.env.LLM_MODEL ?? 'MiniMax-M3'
  console.log(`问：${question}`)
  console.log(`请求 ${provider} / ${model}（maxTokens=8192）`)
  const texts: string[] = []
  let reasoning = 0
  let usage: { inputTokens?: number; outputTokens?: number } | undefined
  // [K8] 时延四项在消费侧采样：TTFT 取首个非空 delta（thinking 模型的
  // reasoning-delta 也算首 token），ITL 只算相邻 text-delta 的间隔，
  // TPOT 用解码窗口 ÷ 输出 token，E2E 从发请求到 finish 帧。
  // 采样点全部在消费侧的实际耗时上取：请求前、首个 delta、每个 text-delta、流结束。
  const startedAt = performance.now()
  let firstDeltaAt: number | undefined
  const textDeltaAt: number[] = []
  // 旧 M03.3 用 maxTokens:200，fuyao 网关的模型会把预算花在 thinking 块上导致
  // 空回答——实测 1024 仍然全部花在推理上（finish=max-tokens，无文本），
  // 给到 8192（与适配器 defaultMaxTokens 一致）才有正文；README 如实记录。
  for await (const chunk of ctx.llm.stream({ provider, model, messages: [userMessage], maxTokens: 8192 })) {
    const at = performance.now()
    if (chunk.type === 'text-delta') {
      texts.push(chunk.text)
      textDeltaAt.push(at)
    } else if (chunk.type === 'reasoning-delta') reasoning += 1
    else if (chunk.type === 'usage') usage = chunk.usage
    // TTFT 取「首个非空 delta」：thinking 模型的第一个 reasoning-delta 也算首 token。
    if (firstDeltaAt === undefined && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')) firstDeltaAt = at
  }
  const endedAt = performance.now()
  const text = texts.join('')
  assert(text.length > 0, '模型没有返回任何文本（适配器或网络有问题）')
  console.log(`答：${text.slice(0, 200)}`)
  console.log(`推理增量块：${reasoning}；用量：${usage?.inputTokens ?? '?'} in / ${usage?.outputTokens ?? '?'} out`)

  // ── 时延四项：消费侧实际耗时的一次性采样（多轮中位数与日志口径见 D16）────────
  const ms = (v: number): string => `${v.toFixed(1)}ms`
  const ttft = (firstDeltaAt ?? endedAt) - startedAt
  const e2e = endedAt - startedAt
  // ITL 只取相邻 text-delta 的间隔（reasoning / tool-call delta 是思考与参数，不算「出正文」）。
  const itl = textDeltaAt.slice(1).map((at, index) => at - textDeltaAt[index]!)
  const sortedItl = [...itl].sort((a, b) => a - b)
  const p50 = sortedItl.length === 0 ? undefined : sortedItl[Math.ceil(sortedItl.length / 2) - 1]
  const itlMean = itl.length === 0 ? undefined : itl.reduce((sum, gap) => sum + gap, 0) / itl.length
  // TPOT = 解码窗口（首 token → 流结束）÷ provider 报的输出 token，与 D16 同口径。
  const outputTokens = usage?.outputTokens
  const tpot = firstDeltaAt !== undefined && outputTokens !== undefined && outputTokens > 0
    ? (endedAt - firstDeltaAt) / outputTokens
    : undefined
  console.log(`时延：TTFT=${ms(ttft)}  E2E=${ms(e2e)}  TPOT=${tpot === undefined ? 'n/a' : `${tpot.toFixed(1)}ms/token`}`)
  console.log(`ITL：均值=${itlMean === undefined ? 'n/a' : ms(itlMean)}  P50=${p50 === undefined ? 'n/a' : ms(p50)}  max=${itl.length === 0 ? 'n/a' : ms(Math.max(...itl))}（${itl.length} 个相邻 text-delta 样本）`)
  assert(e2e >= ttft, 'E2E 不应小于 TTFT')
}

await ctx.fiber.dispose()
console.log('\nLLM_ADAPTER_OK')