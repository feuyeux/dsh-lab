# D04 · dsh 的模型接入示例

本示例讲模型接入层这条接缝：适配器的发现面、`llm/stream` waterfall 的环绕与拦截、合成 SSE 的离线端到端验证、真实网关调用。两个自写适配器都在 `cordis.patch.yml` 里声明——`anthropic-compat` 全程在位，`scripted-adapter` 行初始禁用、S2 用行句柄临时启用，代码里没有一处 `ctx.plugin()`。

两条路径分明：**机制路径**（`pnpm run mechanism`）跑 S1–S3 全程离线、不需要 key；**真实调用路径**（`pnpm start`）的 S4 发起真实 provider 请求，需要 `.env` 里的 `LLM_API_KEY`，缺 key 明确失败（fail loud），绝不静默跳过。版本面 `@deepseek-ai/*` 0.3.0-rc.2、`@deepseek-ai/cordis` 4.2.0。

> **本篇的证据来源**：S1–S3 的实测是本机实跑（Node 26.12.1 / Bun 1.4.4，机制路径不需要 key）。录制时演示目录里已有指向 fuyao 网关的 `.env`，所以用显式进程变量把 `LLM_BASE_URL` / `LLM_MODEL` / `LLM_VENDOR` 钉回默认的 MiniMax 端点——`examples/D04-dsh-llm-adapter-demo/src/env.ts` 不覆盖已存在的进程变量（锚点 [K9]），S1/S3 的端点行因此与「无 `.env`」一致。S4 也是本机实跑（有 key，fuyao 网关，`LLM_MODEL=fuyao-coding`），回答与用量非确定，只记一次留档。

配套源码：[llm 包](../../sources/deepseek-harness/packages/llm/llm/src/index.ts)（LlmAdapter 契约、`llm/stream` waterfall、错误模型与凭据缝）。

> **先跑起来**
>
> ```bash
> cd examples/D04-dsh-llm-adapter-demo
> pnpm install
> pnpm start          # mechanism 路径打印 S1–S4：路由、waterfall、合成 SSE 端到端
> ```
>
> **学完你能** —— 写一个自己的 LlmAdapter（只需实现 stream()），并说清 llm/stream waterfall 的签名。
> **前置** —— D03（上下文装配）；`pnpm start` 需要 `LLM_API_KEY`，`pnpm run mechanism` 与 `pnpm test` 不需要。

![D04 · 模型接入层：适配器发现面 → llm/stream waterfall → Anthropic 兼容适配器](diagrams/llm-adapter-seam.svg)

交互版：[llm-adapter-seam.html](diagrams/llm-adapter-seam.html) · IR 源：[llm-adapter-seam.architecture.json](diagrams/llm-adapter-seam.architecture.json)

## 0 知识点清单

本篇 十 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 发现面是一对：适配器只必须实现 `stream()`，`providerInfo` / `listModels` / `resolveModel` 都能覆写，服务端各有对应的查询面 | 第 3 节 · `examples/D04-dsh-llm-adapter-demo/src/index.ts:86` |
| K2 | 声明式装配也能做运行时开关：按 `options.id` 找行句柄拨 `disabled`，挂载与回收都交给 loader，代码里没有一处 `ctx.plugin()` | 第 4 节 · `examples/D04-dsh-llm-adapter-demo/src/index.ts:72` |
| K3 | `llm/stream` waterfall 有两种用法：调 `next()` 再包一层＝观察/改写，不调 `next()` 直接返回＝拦截 | 第 4 节 · `examples/D04-dsh-llm-adapter-demo/src/index.ts:111` |
| K4 | chunk 是协议帧不是文本段：正文只装在 `text-delta` 里，计数器数的是帧数（5 帧 ≠ 5 段正文） | 第 4 节 · `examples/D04-dsh-llm-adapter-demo/src/index.ts:56` |
| K5 | 解析与映射可以完全离线验证：stub 掉进程级 `globalThis.fetch` 喂合成 SSE，真实适配器照常走完请求构造 → SSE 解析 → 事件状态机 → chunk 序列 | 第 5 节 · `examples/D04-dsh-llm-adapter-demo/src/index.ts:182` |
| K6 | 进程级全局状态必须还原：stub 的 `fetch` 与伪造的 key 不还原，就会漏给后面的真实调用 | 第 5 节 · `examples/D04-dsh-llm-adapter-demo/src/index.ts:217` |
| K7 | 缺 key 要 fail loud：在发出请求之前抛带指引的错误，绝不静默跳过——跳过会让人以为链路通了 | 第 6 节 · `examples/D04-dsh-llm-adapter-demo/src/index.ts:230` |
| K8 | 时延四项在消费侧采样：TTFT 取首个非空 delta（`reasoning-delta` 也算首 token），`E2E ≥ TTFT` 是基本不变式 | 第 6 节 · `examples/D04-dsh-llm-adapter-demo/src/index.ts:246` |
| K9 | `.env` 不覆盖进程变量：显式导出的进程变量优先于文件里的值（换网关只改环境变量） | 第 2 节 · `examples/D04-dsh-llm-adapter-demo/src/env.ts:20` |
| K10 | 自写适配器是 cordis 插件形态：`name` / `inject` / `apply` 三件套，`registerAdapter` 内部走 `ctx.effect`，fiber 销毁即回收 | 第 4 节 · `examples/D04-dsh-llm-adapter-demo/src/plugins/scripted-adapter.ts:38` |

## 1 机制：一条接缝，三件事

**考点** —— K1、K3

> `ctx.llm.stream()` 是唯一入口：适配器把某个 provider 的线协议解析并映射成统一的 chunk 协议，`llm/stream` waterfall 环绕每一次调用。换网关只改配置，不改管线。

| 场景 | 问题 | 手段 | 需要 key |
|:-----|:-----|:-----|:---------|
| S1 路由与模型目录 | 适配器的发现面长什么样？ | `listProviders` / `listModels` / `resolveModelInfo` | 否 |
| S2 llm/stream waterfall | 怎样环绕/拦截每次模型调用？ | 脚本化适配器 + waterfall 监听器包流计数 | 否 |
| S3 合成 SSE 端到端 | Anthropic SSE → chunk 的解析与映射对不对？ | stub `globalThis.fetch` 喂真实适配器一段合成 SSE | 否 |
| S4 真实调用 | 真网关上整条链路通不通？ | 真实请求 fuyao/MiniMax 兼容网关 | **是** |

自写适配器 `anthropic-compat` 不是玩具：它处理 system 分离、tool_result 折叠、thinking 签名回放（minimax 严格 / fuyao 宽容两档 vendor 策略）、SSE 事件状态机、用量累计与缓存扣减，并带 13 个单测覆盖 5 个导出纯函数。官方只发布了 DeepSeek 原生路由与 pi-ai 多路由转发，没有直接讲 Anthropic Messages + SSE 协议的适配器——亲手写一遍才理解这条接缝。

错误映射按 0.3.0-rc.2 的 `BuiltinLlmFailureCode` 码表：协议/格式类 → `MALFORMED_RESPONSE`，不支持的输入/响应 → `INVALID_RESPONSE`，reasoningEffort 无档位 → `MODEL_UNSUPPORTED`，HTTP 错误 → `` `HTTP_${status}` ``（401/403 仍是 `AUTH`）。

## 2 装配：九行底座 + 三行

**考点** —— K2、K9、K10

在 agent-loop 的九行底座（timer / system-prompt / tools / tool-registry-native / session / session-projection / agent / llm / agent-loop）上追加三行，共 **12 行**：

| 行 id | 包 | 说明 |
|---|---|---|
| `credentials-local` | `@deepseek-ai/dsh-credentials-local` | 凭据缝；CredentialProvider 子类，一行即服务 |
| `anthropic-compat` | `./src/plugins/anthropic-compat/index.ts` | 自写适配器；`provider/apiKeyEnv/maxTokens` 配置，环境变量可覆盖 |
| `scripted-adapter` | `./src/plugins/scripted-adapter.ts` | `disabled: true` 初始禁用，S2 用行句柄开关临时启用 |

```yaml
    # ── 凭据缝：适配器的 resolveApiKey 先查这里，再回退进程环境 ─────────────
    - id: credentials-local
      name: '@deepseek-ai/dsh-credentials-local'

    # ── 自写适配器：一行装配注册 anthropic-compat 路由 ──────────────────────
    # baseURL/model/vendor 都能被环境变量覆盖（LLM_BASE_URL / LLM_MODEL / LLM_VENDOR），
    # 切网关不改装配清单。默认指向 MiniMax 官方 Anthropic 兼容端点。
    - id: anthropic-compat
      name: './src/plugins/anthropic-compat/index.ts'
      config:
        provider: anthropic-compat
        apiKeyEnv: LLM_API_KEY
        maxTokens: 8192

    # 脚本化适配器也走声明式：初始禁用，S2 用行句柄的 disabled 开关临时启用。
    - id: scripted-adapter
      name: ./src/plugins/scripted-adapter.ts
      disabled: true
```

出处：`examples/D04-dsh-llm-adapter-demo/cordis.patch.yml:41-58`

依赖链的关键两点：

1. **适配器注入 `llm`**：`apply()` 里 `ctx.llm.registerAdapter([provider], adapter)`，内部走 `ctx.effect`——路由的注册/注销跟着服务树走，fiber dispose 自动回收。
2. **凭据是机会主义消费**：`resolveApiKey()` 先 `ctx.get('credentials')`，有服务就用 `credentials.resolve(credentialRef(ref))`（0.3.0-rc.2 的 CredentialRef 是品牌化字符串，用 `credentialRef(name)` 构造，不是对象；`resolve()` 返回 `{value, source} | undefined`），没有就回退 `process.env[apiKeyEnv]`。所以 `credentials-local` 这一行可拆可留，机制路径两者都不需要。凭据缺失不在启动期抛错——真正调用模型时才报 `MISSING_CREDENTIAL`，否则连纯本地读都会失败。

## 3 场景①：S1 路由与模型目录——发现面

**考点** —— K1

**装配**——就是 §2 里 `anthropic-compat` 那一行；它的 config 决定对外公开的路由名、key 的环境变量名与默认预算：

```yaml
    - id: anthropic-compat
      name: './src/plugins/anthropic-compat/index.ts'
      config:
        provider: anthropic-compat
        apiKeyEnv: LLM_API_KEY
        maxTokens: 8192
```

出处：`examples/D04-dsh-llm-adapter-demo/cordis.patch.yml:48-53`

**驱动**——三个发现面调用各配一条断言（路由已注册 / 目录非空 / 元数据形状）：

```ts
// ── S1：路由与模型目录——发现面 ────────────────────────────────────────────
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
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:85-101`（锚点 [K1] 在 :86）

**实测**：

```text
=== S1 路由与模型目录 ===
已注册路由：anthropic-compat
模型目录：MiniMax-M3
resolveModelInfo：id=MiniMax-M3，defaultMaxTokens=8192
```

**机制**——`LlmAdapter` 在 0.3.0-rc.2 只有 `stream()` 一个必需方法，`providerInfo()` / `listModels()` / `resolveModel()` 都是可覆写的发现面；服务侧对应 `ctx.llm.listProviders()` / `listModels(provider)` / `resolveModelInfo(provider, model)`。`resolveModel` 返回 `{provider, id, name, defaultMaxTokens}`——**0.3.0-rc.2 不再有 `capabilities` 字段**，旧代码的 `as any` 形状会直接 typecheck 失败。

## 4 场景②：S2 llm/stream waterfall——环绕每次模型调用

**考点** —— K2、K3、K4、K10

**装配**——脚本化适配器也是一行，初始禁用：

```yaml
    - id: scripted-adapter
      name: ./src/plugins/scripted-adapter.ts
      disabled: true
```

出处：`examples/D04-dsh-llm-adapter-demo/cordis.patch.yml:56-58`

**驱动**——先按 id 找行句柄拨开关（挂载与回收交给 loader），再挂一个 waterfall 监听器，把上游流包一层：计数、逐帧打印，最后断言帧数、文本长度与 5 帧的顺序：

```ts
// [K2] 声明式装配也能做运行时开关：patch 清单里声明的行，按 options.id 找行句柄，
// 场景只做 disabled 开关，挂载与回收都交给 loader——代码里没有一处 ctx.plugin()。
async function setScripted(ctx: Context, enabled: boolean): Promise<void> {
  const entry = [...ctx.loader.entries()].find(row => row.options.id === 'scripted-adapter')
  if (!entry) throw new Error('cordis.patch.yml 里没有 id=scripted-adapter 的行')
  await entry.update({ disabled: !enabled })
  await ctx.loader.await()
}
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:72-79`（锚点 [K2] 在 :72）

```ts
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
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:107-138`（锚点 [K3] 在 :111）

`describeChunk` 是同文件的纯函数（`examples/D04-dsh-llm-adapter-demo/src/index.ts:59`，锚点 [K4] 在 :56），把一帧压成一行：

```ts
function describeChunk(chunk: StreamChunk): string {
  switch (chunk.type) {
    case 'block-start': return `block-start index=${chunk.index} blockType=${chunk.blockType}`
    case 'text-delta': return `text-delta index=${chunk.index} text=${JSON.stringify(chunk.text)}（${chunk.text.length} 字符）`
    // …其余 5 个成员同理：reasoning-delta / tool-call-delta / block-end / usage / finish
  }
}
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:56-70`（锚点 [K4] 在 :56）

**实测**：

```text
=== S2 llm/stream waterfall ===
llm/stream 命中：provider=lab-scripted model=seed
  经手 1：block-start index=0 blockType=text
  经手 2：text-delta index=0 text="已记录。这条回答由脚本化适配器产出，用于跨会话引用演示。"（28 字符）
  经手 3：block-end index=0 blockType=text
  经手 4：usage 32 in / 24 out
  经手 5：finish reason=stop
waterfall 命中 1 次，经手 5 个 chunk，文本长度=28
```

**对账**——这 5 帧全部由 `ScriptedAdapter.stream()` 的 5 条 `yield` 产出（`examples/D04-dsh-llm-adapter-demo/src/plugins/scripted-adapter.ts:26-30`），`LlmRuntime` 在成功路径上逐条原样透传，不补 `start` / `usage` / `finish`（只有适配器抛错时才补一条终止 `finish`，`sources/deepseek-harness/packages/llm/llm/src/index.ts:1203-1211`）：

| # | `type` | 关键字段 | 说明 |
|:--|:-------|:---------|:-----|
| 1 | `block-start` | `index=0`、`blockType=text` | 开一个文本块 |
| 2 | `text-delta` | `index=0`、正文 28 字符 | **整段一次性给出**，不是逐 token |
| 3 | `block-end` | `index=0`、`block={type:'text'}` | 收块；全文在这里再出现一次，不参与文本拼接 |
| 4 | `usage` | `32 in / 24 out` | 适配器写死的假用量 |
| 5 | `finish` | `reason.kind=stop` | 正常结束 |

`文本长度=28` 只来自第 2 帧（`texts` 只收 `text-delta`，帧数与顺序的语义见上面 [K4] 的对账表）；`model: 'seed'` 只是标签——脚本适配器的 `stream(_options)` 忽略入参。

**机制**——事件签名是 `(options, next: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>`，两种用法（观察/改写 vs 拦截）见 [K3] 的注释。启用后命中 1 次、经手 5 个 chunk，场景结束再禁用——`off()` 归还监听、行开关归还注册，两条缝都可逆。S1 的「已注册路由只有 anthropic-compat」正是同一个开关的正面证据：禁用行不进发现面。

## 5 场景③：S3 合成 SSE 端到端——解析与映射的离线验证

**考点** —— K5、K6

**装配**——不加任何行：复用 §2 的 `anthropic-compat`，只把 `globalThis.fetch` 换成 stub（返回一段手工构造的合法 Anthropic Messages SSE：`message_start` → text block → delta×2 → `block_stop` → `message_delta(end_turn)` → `message_stop`）。

**驱动**——让**真实适配器**走完整条解析链路；场景代码不做协议转换，只从产出的 chunk 序列里取值（文本 / finish / usage）并断言四件事。先把进程级的 `globalThis.fetch` 换成 stub：

```ts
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
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:182-191`（锚点 [K5] 在 :182）

然后取产物、断言：

```ts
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
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:196-213`

stub 与伪造的 key 都是**进程级**的，`finally` 里必须还原——不还原就会漏给后面的 S4 真实调用：

```ts
  } finally {
    // [K6] 全局状态必须还原：stub 的 fetch 与伪造的 key 都是进程级的，
    // 不还原就会漏给后面的 S4 真实调用（那正是「看起来好好的突然失败」的来源）。
    globalThis.fetch = originalFetch // 还原，别让 stub 漏给 S4 的真实调用
    if (originalKey === undefined) delete process.env.LLM_API_KEY
    else process.env.LLM_API_KEY = originalKey
  }
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:216-222`（锚点 [K6] 在 :217）

**实测**（录制时钉住默认 MiniMax 端点；`.env` 里配了 `LLM_BASE_URL` 时该行跟随它——换网关只改配置）：

```text
=== S3 合成 SSE 端到端（离线）===
线协议端点：https://api.minimaxi.com/anthropic/v1/messages
归属头在场：true，x-api-key 在场=true
chunk 取值：text=你好，护栏。，finish=stop，usage=12 in / 7 out
```

**机制**——链路是：请求构造（system 分离、归属头、`x-api-key`）→ SSE 解析（`parseSseData` 跨 chunk 拼行）→ 事件状态机 → chunk 序列。断言的四件事：端点是 `/v1/messages`、文本拼接为「你好，护栏。」、`finish=stop`、用量 12 in / 7 out 从事件累计（不猜不补）。归属头的 user-agent 是 0.3.0-rc.2 的硬约定：每个 provider 请求必带。整条路径不需要任何网络与 key——S4 失败时它是第一排查现场。

## 6 场景④：S4 真实调用——只验链路，fail loud

**考点** —— K7、K8

**装配**——同一条 `anthropic-compat` 路由，装配清单一个字不改；改的只是 `.env`：`LLM_API_KEY` 必填，`LLM_BASE_URL` / `LLM_MODEL` / `LLM_VENDOR` 可选（复制 `.env.example` 即可）。

**要演示什么**——S3 已经用合成 SSE 验证了解析与映射，但它把 `globalThis.fetch` 换成了 stub，鉴权、真实网络、真实 SSE 分帧、真实用量全都绕过了。S4 补的就是这一段：同一条 `anthropic-compat` 路由在没有 stub 的情况下，能不能**打通真实网关并拿到一条完整的流**。它**不是**内容评测——断言只要求「有正文」，不问「正文说得对不对」。

**请求的是什么**——逐项都来自源码与 `.env`，没有隐藏参数：

| 项 | 取值 | 来源 |
|---|---|---|
| 路由 | `DSH_MODEL_PROVIDER ?? 'anthropic-compat'` | 可选环境变量 / 适配器在清单里注册的名字 |
| 模型 | `LLM_MODEL ?? 'MiniMax-M3'`（本次实跑是 `fuyao-coding`） | `.env` 或默认 |
| 端点 | `${LLM_BASE_URL}/v1/messages`（本次实跑是 fuyao 网关） | `.env` 或适配器默认 |
| 消息 | 与 S2/S3 共用的同一条 `userMessage`：「用中文写一段约 100 字的短文：介绍一下水循环。」（S2/S3 的离线替身不消费它，只有 S4 会真的回答） | 源码常量 `question` |
| 预算 | `maxTokens: 8192` | 源码写死，理由见下面的「机制」 |
| 请求头 | `x-api-key`（`resolveApiKey()`：先凭据服务，再 `.env`）+ 归属 `user-agent` | 适配器 |

**预期是什么**——把确定性分清楚，才知道这条场景到底在断言什么：

| 确定的（契约保证 / 断言） | 不确定的（只记录，不作断言） |
|---|---|
| 不抛错；最后一个 chunk 是 `finish`（适配器契约：`usage` 在终止帧之前、之后没有别的帧） | 回答的具体文字 |
| 正文非空（`text.length > 0`，唯一的内容类断言） | 推理增量块数（本次 122） |
| `usage` 的桶要么有值、要么如实缺失，不伪造 | 用量数字（本次 45 in / 490 out） |
| `E2E ≥ TTFT`（时延四项的基本不变式） | 四个时延数字（本次 TTFT 212.5ms / TPOT 6.1ms·token⁻¹ / E2E 3185.5ms / ITL 19 样本） |
| Node / Bun 行为一致（同一份代码、同一适配器） | 同一问题重跑，措辞、长度与时延都会变 |

**为什么问这句**——问句要自包含（不需要任何项目背景，谁都能核对答案），又要**足够长**：只回四个字的问题只会产生 1–2 个 `text-delta`，ITL 就没有样本可算。约 100 字的水循环短文两头都满足。断言仍然只查「正文非空」、不比对内容——不同网关的措辞不同，S4 验的是管线与时延口径，不是答案文本。

**时延四项怎么算**——采样点全在消费侧的实际耗时上（`performance.now()`），一次真实调用顺手得到四类数字：

| 指标 | 起点 → 终点 | 本次实测 | 说明 |
|---|---|---|---|
| `TTFT`（Time To First Token，首 token 延迟） | 发请求 → 首个非空 delta | 212.5ms | 首个 delta 若是 `reasoning-delta`（思考块）也算，这就是首 token 的等待 |
| `ITL`（Inter-Token Latency，token 间延迟） | 相邻 `text-delta` 的间隔 | 均值 28.7ms / P50 18.4ms / max 223.8ms（19 样本） | 只算「出正文」的帧；样本数取决于网关的分帧粒度 |
| `TPOT`（Time Per Output Token，每 token 平均耗时） | 首 delta → 流结束，除以 `usage.outputTokens` | 6.1ms/token | 解码窗口 ÷ 输出 token；`outputTokens` 含 thinking token，所以是混合口径 |
| `E2E`（End-to-End，端到端耗时） | 发请求 → `finish` 帧 | 3185.5ms | 用户体感的整段耗时 |

一个必须说清的边界：这四项**只有真实调用才有意义**——S2 的脚本化适配器与 S3 的 stub 都是瞬时返回，TTFT/ITL 会恒为空或 0。多轮测量、中位数、从持久化 chunk 时间戳还原的同一套指标（不靠消费侧计时）在 [D16 篇](../D16-dsh-perf-metrics-demo/README.md)；本篇只做一次消费侧采样，单次数字不足以归因运行时差异。

**驱动**——缺 key 时直接抛带指引的错误；有 key 时走 `ctx.llm.stream({provider, model, messages, maxTokens: 8192})`，收集 text-delta / reasoning-delta / usage，同时在消费侧打四个时间点（请求前、首个 delta、每个 text-delta、流结束）算时延：

```ts
  const key = process.env.LLM_API_KEY
  if (key === undefined || key === '') {
    throw new Error(
      '缺少 LLM_API_KEY：S4 要发起真实的 provider 请求。复制 .env.example 为 .env 并填入 key 后重跑；' +
      '只跑机制路径请用 pnpm run mechanism（不需要 key）。',
    )
  }
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:232-238`（锚点 [K7] 在 :230）

```ts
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
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:243-266`（锚点 [K8] 在 :246）

```ts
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
```

出处：`examples/D04-dsh-llm-adapter-demo/src/index.ts:274-285`

**实测（机制路径，实跑）**——`--mechanism` 下 S4 整段跳过，只留一行说明：

```text
=== S4 真实调用：--mechanism 跳过（机制路径不需要 key）===
```

**实测（缺 key 时，fail loud）**——S4 在发出请求之前就失败，不静默跳过。复现方式：删掉 `.env`，或把 `LLM_API_KEY` 置空（`$env:LLM_API_KEY=''`）后跑 `pnpm start`；首行逐字如下，其后是 Node 堆栈（略）：

```text
Error: 缺少 LLM_API_KEY：S4 要发起真实的 provider 请求。复制 .env.example 为 .env 并填入 key 后重跑；只跑机制路径请用 pnpm run mechanism（不需要 key）。
```

**实测（真实调用，本次实跑）**——fuyao 网关、`LLM_MODEL=fuyao-coding`；「问 → 请求 → 答 → 时延」四行连读就是这条链路的可观察产物。回答、用量与时延每次不同，这里只是这一次的留档：

```text
=== S4 真实调用 ===
问：用中文写一段约 100 字的短文：介绍一下水循环。
请求 anthropic-compat / fuyao-coding（maxTokens=8192）
答：水循环是水在海洋、陆地和大气之间循环往复的过程。太阳照射使水面蒸发、植物蒸腾，水汽上升成云；遇冷凝结后以雨雪降落，汇入江河湖泊或渗入地下，最终流回海洋。它不断补充淡水资源、调节气候，是生命和生态系统的重要基础。
推理增量块：122；用量：45 in / 490 out
时延：TTFT=212.5ms  E2E=3185.5ms  TPOT=6.1ms/token
ITL：均值=28.7ms  P50=18.4ms  max=223.8ms（19 个相邻 text-delta 样本）

LLM_ADAPTER_OK
```

**机制**——`maxTokens: 8192` 的来历见上面驱动代码的注释（provider 特性，不是适配器 bug）。用量从 `message_start` 与 `message_delta` **两个事件都读**——网关可能把 `input_tokens` 报在后者；端点自身不报的桶仍如实缺失，适配器不做假账。`.env` 由 `examples/D04-dsh-llm-adapter-demo/src/env.ts` 的手写 32 行加载器读入（不依赖 dotenv 包，锚点 [K9] 在 :20）：显式导出的进程变量优先于文件。

## 7 运行

```bash
cd examples/D04-dsh-llm-adapter-demo
pnpm install              # @deepseek-ai/* 依赖（含自动安装的 peer）
#
pnpm run mechanism        # Node：S1–S3 离线，不需要 key，末行 LLM_ADAPTER_OK
pnpm run mechanism:bun    # Bun：同上，正文逐行一致（仅首行 runtime 标识不同）
#
pnpm test                 # node --test：13 pass / 0 fail
pnpm run test:bun         # bun test：13 pass / 0 fail
#
cp .env.example .env      # 只有真实调用路径需要：填 LLM_API_KEY（可选 LLM_BASE_URL/LLM_MODEL/LLM_VENDOR）
pnpm start                # Node：S1–S4，S4 真实调用
pnpm run start:bun        # Bun：同上
```

机制路径的实测输出（本机实跑，Node 26.12.1；Bun 1.4.4 正文逐行一致，只有首行 runtime 标识不同）= 第 3～6 节的四段实测按序拼接 + 末行 `LLM_ADAPTER_OK`：

```text
runtime = node v26.12.1
……
LLM_ADAPTER_OK
```

留档：[runtime/out-node.txt](runtime/out-node.txt) / [runtime/out-bun.txt](runtime/out-bun.txt)——这两份是**机制路径**的实跑输出；真实调用路径的回答、用量与时延每次都不同，不落盘。

## 8 文件与验证

```text
D04-dsh-llm-adapter-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 19 依赖精确 pin；双运行时脚本；tsconfig 只做类型检查
├── cordis.yml            # []：根配置留空，装配全在 patch 清单
├── cordis.patch.yml      # 12 行最小树：九行底座 + 凭据 + 两个自写适配器
├── .env.example          # 真实调用路径的四个变量模板（复制为 .env，已 gitignore）
├── src/
│   ├── index.ts          # 四个场景 + setScripted 行开关 + fail-loud
│   ├── env.ts            # 32 行手写 .env 加载器（进程变量优先）
│   └── plugins/
│       ├── anthropic-compat/   # 自写适配器（618 行）+ 13 个单测
│       └── scripted-adapter.ts # 离线脚本化适配器，S2 用
├── runtime/              # 留档输出：out-node.txt / out-bun.txt（机制路径实跑）
└── diagrams/             # 接缝图（SVG / 交互 HTML / IR）
```

机制路径不依赖任何环境变量、端口或外部服务；真实调用路径才需要 `.env`。S3 的线协议端点跟随 `LLM_BASE_URL`，留档输出因此随 `.env` 形态变化。

## 9 延伸阅读

模型接入层的源码：[llm 包](../../sources/deepseek-harness/packages/llm/llm/src/index.ts)（请求管线的三段 waterfall）与 `llm/stream` 的事件面；凭据缝见 [D13 篇](../D13-dsh-storage-demo/README.md)；流式性能与 token 口径见 [D16 篇](../D16-dsh-perf-metrics-demo/README.md)。

## 10 本篇不覆盖

- **重试与退避策略**（`llm-retry`、错误分类、`Retry-After`）：[D20 篇](../D20-dsh-reliability-demo/README.md)。
- **多模态与图片外置**（`compaction-image-offload`）：[D20 篇](../D20-dsh-reliability-demo/README.md)。
- **官方路由**（`llm-deepseek`、pi-ai 转发）：本篇只演自写适配器这一条缝。
- **凭据的完整生命周期**（登录、刷新、账号切换）：[D13 篇](../D13-dsh-storage-demo/README.md) 与 `packages/identity/**`。
- **流式性能指标的完整统计**（多轮中位数、ITL 分位、从持久化 chunk 时间戳还原而非消费侧计时）：[D16 篇](../D16-dsh-perf-metrics-demo/README.md)。本篇 S4 只在消费侧做一次采样，够看清四项的定义，不够做运行时比较。

## 11 小结

- 模型接入层的全部接缝就三件：适配器的发现面 + `stream()` 的解析与映射、`llm/stream` waterfall 的环绕/拦截、凭据的机会主义消费——12 行装配即可跑通；
- 声明式装配也能做运行时开关：`scripted-adapter` 行初始禁用，行句柄的 `disabled` 开关让挂载与回收都交给 loader，场景代码不碰 `ctx.plugin()`；
- 解析与映射的正确性可以完全离线验证（合成 SSE + stub fetch），真实调用失败时先跑机制路径定位是适配器还是网关的问题；
- rc.3 迁移的三处形状变化（错误码表、`resolveModel`、`CredentialRef`）都由 typecheck 兜底，`as any` 绕不过去——这正是类型契约的价值。

兄弟示例：[dsh-agent-loop-demo](../D05-dsh-agent-loop-demo/README.md)（stream 的消费端：循环怎样把 chunk 变成会话事件）、[dsh-boot-demo](../D01-dsh-boot-demo/README.md)（boot() + 声明式 patch 的装配方式）、[dsh-tool-pipeline-demo](../D02-dsh-tool-pipeline-demo/README.md)（模型输出之后的工具管线五段）。
上一篇：[D03 · dsh 的上下文装配示例](../D03-dsh-context-demo/README.md) ｜ 下一篇：[D05 · dsh 的 agent 循环示例](../D05-dsh-agent-loop-demo/README.md)
