# D16 · dsh 的流式性能与 token 统计示例

本示例演示 TTFT / TPOT / ITL / E2E 四类时延指标与 token 统计，全部站在官方实现上——`dsh-session-stats` 的 sessionStats 投影、`dsh-llm` 落账时打包的 chunk 时间戳、`dsh-token-meter` 的四个投影与 `deriveTurnTokenUsage()`。示例不挂监听器、不自己计时：时间戳与用量都是写日志时就记好的事实，这里只做读取、还原与对账。

两条入口，一条要 key 一条不要：

| 入口 | 跑什么 | 需要 `LLM_API_KEY` |
|:--|:--|:--|
| `pnpm start` / `start:bun` | S1–S5：真实网关调用，默认 3 轮 × 2 条 turn | 是（缺 key 在 boot 前 fail-loud） |
| `pnpm run telemetry` / `telemetry:bun` | S6–S8：脚本化夹具 + 本机 OTLP collector | 否 |

真实路径的数字是网关当时状态的快照（方差在 provider 侧，所以默认测 3 轮、跨轮给中位数与极差）；离线路径的数字确定，双运行时逐行一致。网关被限流（HTTP 429）时真实路径不会硬跑到断言失败：有界重试耗尽就明确**跳过**（末行 `PERF_METRICS_SKIPPED`），不把跳过记成通过——见第 5 节。

> **先跑起来**
>
> ```bash
> cd examples/D16-dsh-perf-metrics-demo
> pnpm install
> pnpm start          # telemetry 路径打印 S6–S8：脚本化夹具 + 本机 OTLP collector + 对账表
> ```
>
> **学完你能** —— 从会话日志里还原 TTFT / TPOT / ITL / E2E，并说清它们各统计哪一层。
> **前置** —— D05、D06（turn 与会话日志）；`pnpm start` 需要 `LLM_API_KEY`，`pnpm run telemetry` 与 `pnpm test` 不需要。

![D16 · 性能指标采集：事件流 → 官方投影 + 自写折叠 → 跨轮汇总](diagrams/perf-metrics-pipeline.svg)

交互版：[perf-metrics-pipeline.html](diagrams/perf-metrics-pipeline.html) · IR 源：[perf-metrics-pipeline.architecture.json](diagrams/perf-metrics-pipeline.architecture.json)

## 0 知识点清单

本篇 十六 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 指标是日志里已记好的事实：四个投影键一次 snapshot 读完，本示例不自己计时 | 第 3 节 · `src/index.ts:148` |
| K2 | 事件流靠 `session/event` 追加流订阅，同步读历史已被上游废弃 | 第 3 节 · `src/index.ts:229` |
| K3 | 多轮测量：每轮独立会话，跨轮看中位数与极差 | 第 3 节 · `src/index.ts:225` |
| K4 | `sessionStats` 是全量日志的纯折叠，八个字段 | 第 3.1 节 · `src/index.ts:356` |
| K5 | 自写折叠与官方投影逐字对账（三个等式每轮都断言） | 第 3.2 节 · `src/index.ts:303` |
| K6 | ITL 只取 text-delta 的间隔，不足两个样本如实报空 | 第 3.2 节 · `src/metrics.ts:61` |
| K7 | step 明细的三段边界口径与官方投影一致 | 第 3.2 节 · `src/metrics.ts:98` |
| K8 | turn 级 E2E = `turn/start → turn/end` 的事件实际耗时 | 第 3.3 节 · `src/metrics.ts:148` |
| K9 | TPOT 是混合口径：输出 token 含 thinking，解码耗时覆盖整段生成 | 第 3.1 节 · `src/metrics.ts:184` |
| K10 | `tokenUsage` 四桶互斥；`contextPressure` 是 last-wins 的实测值 | 第 3.4 节 · `src/index.ts:393` |
| K11 | `deriveTurnTokenUsage` 可证明才给数，否则返回 undefined | 第 3.5 节 · `src/index.ts:420` |
| K12 | dsh-otel 只发 OTLP log 记录，span / metric 是消费方折出来的投影 | 第 4.2 节 · `src/telemetry-projection.ts:152` |
| K13 | 截断前缀 = 授权语义：只有被授权的那段才会离开进程 | 第 4.1 / 4.3 节 · `src/telemetry.ts:151` |
| K14 | 断言与打印读的是导出物，不是中间变量 | 第 4.2 节 · `src/telemetry-export.ts:75` |
| K15 | 本机 loopback collector 让真 SDK 序列化与 HTTP 传输真跑一遍 | 第 4.1 节 · `src/telemetry-collector.ts:134` |
| K16 | 限流是网关侧的事实：只在首块失败时重试，重试耗尽就如实跳过 | 第 5 节 · `src/index.ts:109` |

## 1 机制：指标是日志里已经记好的事实

dsh 的指标分两层：**采集层**在落日志时打时间戳（`TimedStreamChunk`、打包记录 `{type:'text-chunks', time0, dt[], texts[]}`），**统计层**把全量事件流纯折叠成投影（sessionStats / tokenUsage / contextPressure / contextBreakdown）。读指标不需要在调用路径上插任何代码。

### 1.1 五层同心结构：每个指标挂在它统计的那一环

![Session / Turn / Step 同心结构与指标粒度](diagrams/session-turn-step-rings.svg)

交互版：[session-turn-step-rings.html](diagrams/session-turn-step-rings.html) · IR 源：[session-turn-step-rings.architecture.json](diagrams/session-turn-step-rings.architecture.json)

| 概念 | 是什么 | 事件边界 |
|:--|:--|:--|
| Session | 一次会话：append-only 事件流，`session/event` 订阅拿到全量事件 | 无成对 start/end；日志本身就是边界 |
| Turn | 一轮对话：一次用户 followup 到该轮收尾 | `turn/start → turn/end` |
| Step | turn 内一次 agent loop 迭代：一次模型请求 + 其工具执行 | `step/start → step/end`；编号跨 turn 连续 |
| Attempt | step 内一次计费的 provider 请求；重试 = 新 attempt | `assistant/attempt`（仅日志）/ `assistant/message`（提交，结算 step） |
| Stream | 一次响应的 chunk 序列：text / reasoning / tool-call delta | 打包记录 `{type:'text-chunks', time0, dt[], texts[]}` |

两个容易混的点：**turn 与 step 不一一对应**（一个 turn 可以有多个 step，step 编号跨 turn 不重置）；**attempt 与 step 也不一一对应**（重试时一个 step 有多个 attempt，只有提交的 `assistant/message` 结算 step，TTFT 取跨 attempt 的首个非空 delta）。

### 1.2 一次 followup 的时序：turn 套 step，step 套 attempt

![一次 followup 的完整时序](diagrams/turn-step-sequence.svg)

交互版：[turn-step-sequence.html](diagrams/turn-step-sequence.html) · IR 源：[turn-step-sequence.sequence.json](diagrams/turn-step-sequence.sequence.json)

同心图给包含关系，时序图给时间轴：turn 内两个 step（为什么不止一个——step 1 的回复是工具调用），step 1 内两段激活条（为什么——一次重试），只有提交的 `assistant/message` 结算 step。失败 attempt 只落 `assistant/attempt`（带 stream 不带 usage），成功才落 `assistant/message`（带 usage + stream）——这是源码里两条结算路径的分界。

### 1.3 每个指标统计的粒度与维度

| 指标 | 粒度 | 口径 |
|:--|:--|:--|
| TTFT | step | 实际耗时：`step/start` → 首个非空 delta；官方 `sessionStats.ttftMs` 是逐 step 的 Σ、`ttftSteps` 是除数；S1 直读投影，S2 逐 step 还原 |
| TPOT | step 导出、会话直除 | `decodeMs ÷ decodeTokens`；解码窗口 = 首 token → `assistant/message`；官方 `sessionStats.decodeMs / decodeTokens`，S1 直除（混合口径，见下） |
| ITL | delta | 相邻 text-delta 的时间差分布（mean / P50 / P99 / max）；官方无聚合字段，原始数据是打包记录的 `dt[]`，S2 用 `expandAssistantStream()` 展开后统计 |
| E2E | turn | `turn/start → turn/end`；官方无此字段，本示例自折（S3 取事件时间差） |
| llmMs / toolMs | 会话累计 | step 区间分别归到模型 / 工具后的 Σ |
| tokenUsage 四桶 | 会话累计 | 逐条已提交 attempt 上报的 usage 折叠；官方 token-meter 三个投影，S4 读投影 + 一次 `measure()` |
| contextPressure | 最近一次请求（last-wins） | provider 实测 prompt 值，不累计（token-meter 投影） |
| contextBreakdown | 下一请求（估计） | system / tools / messages 的启发式分解（token-meter 投影） |
| deriveTurnTokenUsage | turn → 逐 attempt | 含 reasoning 与路由的精确 usage；不可证明返回空；官方 `deriveTurnTokenUsage(events)`，S5 按 turn 切事件喂入 |
| trajectory 五 token 数 | 单条 assistant 消息 | input / output / reasoning / cacheRead / cacheWrite，见 [D07 篇](../D07-dsh-trajectory-probe-demo/README.md) |

一句话收口：时间维度（TTFT / TPOT / E2E / llmMs / toolMs）量实际耗时，token 维度（四桶 / pressure / breakdown / derive / trajectory）量用量，ITL 是唯一的分布维度；三者读的是同一条日志，只是折叠粒度不同。

### 1.4 官方来源与本示例的做法

两处口径值得先说清：

- **TPOT 是混合口径**：`decodeTokens` 来自 provider 的 `outputTokens`，含 thinking token；解码耗时覆盖整段生成。所以它是「整段生成的平均速度」，纯正文的逐 token 体验看 ITL——ITL 只取 text-delta 的间隔，reasoning-delta 与 tool-call-delta 不算。
- **ITL 的原始数据一直在日志里**：assistant 流落账时按 `time0 + dt[]` 打包，`expandAssistantStream()` 无损展开成带时间戳的 delta，相邻 text-delta 的时间差就是 ITL 样本，不需要任何运行时计时。

### 1.5 为什么必须多轮

TTFT / E2E 的大头在 provider 侧——网关排队、prefill、推理模型的思考时长，逐次随机：同一运行时内实测 TTFT 可以从几百毫秒到二十秒，快慢顺序在 Node 与 Bun 之间随机互换。所以单次数字不能用来归因运行时差异。示例默认跑 `PERF_ROUNDS`（默认 3）轮，每轮一个全新会话（上下文不跨轮累积，prefill 规模一致）、轮内两条 turn（短回答 + 长正文），每轮都做口径对账，最后给跨轮中位数与极差。预热也消不掉 provider 方差（实测预热后 TTFT 极差仍有数秒），能稳下来的是运行时敏感的口径：ITL P50 与 TPOT。

## 2 装配：十一行底座 + 两个指标包 = 13 行

在 agent-loop 的九行底座上追加凭据与自写适配器两行，再加两个指标包：

```yaml
    # 官方时延投影：一行即服务，注册 sessionStats 键到投影注册表。
    - id: session-stats
      name: '@deepseek-ai/dsh-session-stats'

    # 官方 token 计量：一行挂四个投影 + ctx.tokenMeter 服务。
    # 对 compaction / llm-retry / image-offload 的依赖都是类型-only，不必装配它们。
    - id: token-meter
      name: '@deepseek-ai/dsh-token-meter'
```

出处：`examples/D16-dsh-perf-metrics-demo/cordis.patch.yml:32-39`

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
```

出处：`examples/D16-dsh-perf-metrics-demo/cordis.patch.yml:52-64`

两条依赖事实决定这些行为：

1. **两个指标包都只注入 `sessionProjections`**：一行即服务，投影键随注册进表，`ctx.sessionProjections.getProjections(session, keys)` 一次读多个键、返回 `{values, asOfSeq}`；token-meter 对 compaction / llm-retry / image-offload 的依赖都是类型-only。
2. **`deriveTurnTokenUsage` 的公开入口是 `@deepseek-ai/dsh-token-meter/client` 子路径**：根导出不含它；`./src/*.ts` 虽在 exports map 里，但 Node 不对 node_modules 内的 .ts 剥类型。`/client` 导出编译好的 JS，双运行时都可用。

## 3 五个读法场景（S1–S5，真实模型路径）

**考点** —— K1、K2、K3、K4、K10

**装配**——五个场景共用第 2 节的同一棵树；每轮结束都先做一次口径对账（自写折叠 vs 官方投影），再进场景。

**驱动**——一次快照读四个投影键：

```ts
// [K1] 指标是日志里已经记好的事实：sessionStats / tokenUsage / contextPressure /
  //   contextBreakdown 四个投影键，一次 snapshot 读完——本示例不在调用路径上计时。
function readStats(session: Parameters<typeof ctx.sessionProjections.snapshot>[0]) {
  const snapshot = ctx.sessionProjections.getProjections(session, [
    'sessionStats', 'tokenUsage', 'contextPressure', 'contextBreakdown',
  ])
  return { snapshot, stats: snapshot.values.sessionStats }
}
```

出处：`examples/D16-dsh-perf-metrics-demo/src/index.ts:148-155`（锚点 [K1] 在 :148）

### 3.1 S1：sessionStats 投影——官方时延口径

**考点** —— K4、K9

**机制**——`sessionStats` 是全量日志的纯折叠，八个字段：`turns / steps / llmMs / toolMs / ttftMs / ttftSteps / decodeMs / decodeTokens`。TTFT 的边界是 `step/start → 首个非空 delta`（`assistant/attempt` 先到先记，跨重试保留）；解码是 `首 token → assistant/message`；TPOT 没有独立字段，就是 `decodeMs / decodeTokens` 直除。

**实测**：

```text
=== S1 sessionStats 投影（官方口径，最后一轮 perf-metrics-r3-mwnhidk9）===
turns=2  steps=2  llmMs=4.5s  toolMs=0ms
ttftMs=1.3s（2 个 step 有首 token，均值 668ms）
decodeMs=3.2s  decodeTokens=180
TPOT = decodeMs / decodeTokens = 17.6ms/token（吞吐 56.7 token/s）
```

### 3.2 S2：step 明细与 ITL 分布——自写折叠对账官方投影

**考点** —— K5、K6、K7

`src/metrics.ts` 的 `foldStepTimings()` 按同一口径逐 step 折出 TTFT / 解码 / 输出 token / ITL 分布（均值 / P50 / P99 / 最大，最近秩法分位），取 `assistant/message` 携带的完整流（attempt 可能只是重试前的一段）。ITL 样本数不设硬门槛：输出长短与 chunk 合并粒度都随机（实测 Bun 有过单轮 7 个样本），样本不足时分位数如实报空，汇总只统计有样本的轮。

**实测**：

```text
=== S2 step 明细与 ITL 分布 ===
  turn/step  TTFT      解码      输出token  ITL均值  P50     P99     最大    样本
  1/1        632ms     679ms     36         23ms     20ms    126ms   126ms   21
  2/1        703ms     2.5s      144        27ms     21ms    447ms   447ms   84
交叉校验通过：ΣTTFT=1.3s、Σ解码=3.2s、Σ输出token=180 与投影一致（每轮都断言）
```

**机制**——交叉校验是运行期断言，每轮都跑：

```ts
  // [K5] 交叉校验：自写折叠与官方投影的三个等式（ΣTTFT / Σ解码 / Σ输出token）每轮都断言，
  // 保证自写统计不引入第二套口径。
  assert(sumTtft === stats.ttftMs && sumDecode === stats.decodeMs && sumTokens === stats.decodeTokens,
    `自写折叠与官方投影不一致：ttft ${sumTtft}/${stats.ttftMs}，decode ${sumDecode}/${stats.decodeMs}，tokens ${sumTokens}/${stats.decodeTokens}`)
```

出处：`examples/D16-dsh-perf-metrics-demo/src/index.ts:303-306`（锚点 [K5] 在 :303）

### 3.3 S3：turn 级 E2E——事件实际耗时

**考点** —— K8

官方投影没有 turn 级端到端字段，`foldTurnTimings()` 取 `turn/start → turn/end` 的事件时间差（未闭合的 turn 不计）。

**实测**：

```text
=== S3 turn 级 E2E ===
  turn 1：E2E=1.3s（1 步）
  turn 2：E2E=3.2s（1 步）
  ΣE2E=4.5s ≥ llmMs+toolMs=4.5s（差额是循环与落日志开销）
```

**机制**——断言 ΣE2E ≥ llmMs + toolMs：E2E 覆盖模型与工具时间，差额是循环与落日志开销。

### 3.4 S4：token-meter——累计、压力、组成、测量

**考点** —— K10

token-meter 注册四个投影键，本场景读三个再调一次服务方法：

- **`tokenUsage`**：会话累计四桶 `uncachedInputTokens / outputTokens / cacheReadTokens / cacheWriteTokens`，四桶互斥（reasoning 已含在 output 里，不重复累计）；断言 output 累计与 S2 逐 step 求和一致。
- **`contextPressure`**：`pressureTokens` 是最近一次请求 provider 上报的 prompt 实测（input + cache 读写，不含输出）；`projectedTokens` 在它之上加可见历史变化的启发式差价；`contextWindow` 来自适配器声明（本副本未声明）。
- **`contextBreakdown`**：启发式的 system / tools / messages 组成分解，只看构成不看总量——固定密度估计对 CJK 系统性偏低，三个数不加总当总量用。
- **`ctx.tokenMeter.measure(session)`**：沿持久尾部重放当前可见历史，返回 `{baseline, totalTokens, surfaceTokens, nodes}`；baseline 三档 `none / estimated / usage`，provider 上报足以锚定时才用 usage。

**实测**：

```text
=== S4 token 统计（token-meter）===
会话累计：uncachedInput=0  output=180  cacheRead=394  cacheWrite=0
上下文压力：pressureTokens=200（最近一次请求的 prompt 实测）  projectedTokens=282（下次请求的锚定估计）  contextWindow=(适配器未声明)
组成分解（启发式，只看构成不看总量）：system=16  tools=0  messages=144
measure()：baseline=usage  totalTokens=344  surfaceTokens=160（5 个可见历史节点）
```

**机制**——上报口径因端点而异，适配器如实转发：MiniMax 官方端点把最终 usage 整体报在 `message_delta`（`message_start` 反而全 0），含 input 与 cache 桶，prompt 命中自动缓存时 `uncachedInput=0`、cacheRead 承担全部输入；fuyao 网关同样在 `message_delta` 报 `input_tokens`，但 cache 桶逐请求时有时无。适配器对两个事件都读全量 usage，端点报过 cache 桶时缺失的桶按 Anthropic 协议补实测 0，从未报过的端点保持省略——不替端点声明它没报的数。

### 3.5 S5：deriveTurnTokenUsage——可证明才给数

**考点** —— K11

`deriveTurnTokenUsage(events)`（token-meter 的 `dsh-token-meter/src/turn-usage.ts`）把一个完整 turn 的持久 attempt 生命周期折成逐 attempt 精确用量，含 `reasoningTokens` 与 provider/model 路由归属。契约是 fail-loud 的：任何生命周期边界缺失、usage 不完整、计数不安全、精确总量矛盾，整体返回 `undefined`，不猜。可证明的条件（`normalizeUsage`）：`totalTokens` 在场，或 `cacheReadTokens + cacheWriteTokens` 双桶齐全。

**实测**：

```text
=== S5 deriveTurnTokenUsage（逐 attempt 精确口径）===
  turn 1：input=0  output=36  total=230  reasoning=(未上报)  routes=anthropic-compat/MiniMax-M3
  turn 2：input=0  output=144  total=344  reasoning=(未上报)  routes=anthropic-compat/MiniMax-M3
  说明：精确口径要求权威 totalTokens，或 input 与 cache 双桶齐全；适配器如实转发上报，
  端点报过 cache 桶时缺失桶按协议补实测 0。不报 input/cache 的端点（如 fuyao 网关）按契约返回空；可证明路径断言见 src/metrics.test.ts。
```

**机制**——真实流下能不能出数取决于端点上报：MiniMax 官方端点报 input + cache 桶，补齐后双桶齐全，S5 给出精确数（含路由归属）；fuyao 网关的 cache 桶逐请求不稳定，缺桶的 turn 按契约返回 `undefined`，S5 如实打印两种结果。可证明路径的完整断言在 `src/metrics.test.ts`：合成一条带权威 totalTokens 与全部可选桶的 turn，断言精确数、reasoning、路由归属逐项相等；再删桶、截断 turn，断言返回空。

## 4 离线遥测：S6–S8（不需要 key）

**考点** —— K12、K13、K14、K15

到 §3 为止，指标都从**本地日志**读。这一节换一条路：把同一段会话交给 `@deepseek-ai/dsh-otel` 的通道导出，在对面（本机 collector / 内存 exporter）折出 span 与指标，再回到 `session-stats` 逐个数字对账。整节离线：模型来自脚本化夹具，导出目的地是本机 loopback，不需要 key、不连外网。

两个入口共用同一个 `cordis.yml`（空数组）与同一个 `boot()`，差异只在 patch 清单：真实入口用 `cordis.patch.yml`（13 行）与真实网关（要 key），离线入口用 `cordis.telemetry.patch.yml`（13 行）与脚本化夹具 `src/plugins/telemetry-fixture.ts`（不需要 key）。

遥测清单与真实清单的差只有四处：去掉 `anthropic-compat` 与 `credentials-local`，加 `otel` 与 `telemetry-fixture`。新增文件各管一件事：

| 文件 | 作用 |
|:--|:--|
| `cordis.telemetry.patch.yml` | 离线装配清单：底座 + 两个指标包 + `otel` + 夹具 |
| `src/plugins/telemetry-fixture.ts` | 脚本化 `LlmAdapter`（按会话位置决定「调工具还是收尾」）+ 确定性工具 `telemetry_mark` |
| `src/telemetry-collector.ts` | 本机 loopback OTLP/HTTP collector（收 `/v1/logs`，也收 gzip） |
| `src/telemetry-projection.ts` | 纯函数：把导出记录折成 `dsh.session ⊃ dsh.turn ⊃ dsh.step` 与 `gen_ai.usage.*` |
| `src/telemetry-export.ts` | 用真 OTel SDK 走内存 exporter 导出 span / metric 并读回 |
| `src/telemetry.ts` | 场景入口（S6–S8）：播种会话 → 两条通道导出 → 投影 → 对账 |
| `src/telemetry.test.ts` | 6 个离线断言（记录解析 / span 树 / 指标 / 两处口径差 / OTLP 摊平） |

### 4.1 S6：dsh-otel 通道——消费方自有，目的地是本机

**考点** —— K13、K15

**装配**——离线清单 `cordis.telemetry.patch.yml`（13 行）：底座 + 两个指标包 + `otel` + 脚本化夹具；与 §3 的真实清单只差四处（见上）。

**驱动**——`pnpm run telemetry` 跑 [src/telemetry.ts](src/telemetry.ts)：播种会话 → 两条通道导出 → 投影 → 对账；S6 这一场只做导出与整批校验。

**实测**——导出物按批校验固定键（`session.id` / scope / `eventName`）与批内事件；全量 32 条事件、截断 24 条，两次 `shutdown()` 都 drain 后才读 collector。

**机制**——`@deepseek-ai/dsh-otel` 只提供一个 Service。**挂载本身不建连接、不发数据、不带采集策略**：通道由消费方 `ctx.otel.createSessionLogReporter(options)`（会话日志，字节上限 4,000,000）或 `createEventReporter(options)`（普通事件，按条 batch）自己创建，endpoint / resource / instrumentation scope / 队列参数 / 诊断回调全部显式给出。

本示例不 mock 通道，而是给它一个真的 HTTP 目的地：`src/telemetry-collector.ts` 在 `127.0.0.1` 上监听内核分配的临时端口，收 OTLP/JSON 的 `/v1/logs`——**SDK 序列化、批处理、HTTP 传输与 `shutdown()` drain 全都真跑了一遍**，却没有一个字节离开本机，也不需要任何 token。**全量**（1 条批次，32 条事件）与**截断**（1 条批次，24 条事件，模拟 `FEEDBACK_ONLY`——只有被新反馈授权的前缀才会离开进程）两条通道的逐步细节与整批校验见 4.4 实测。

### 4.2 S7：span / metric 由消费方折

**考点** —— K12、K14

**装配**——同一棵离线树（清单同上），不新增装配。

**驱动**——把导出的 OTLP 记录折成 `dsh.session ⊃ dsh.turn ⊃ dsh.step` 三层 span 与 7 个 Counter，再用真 OTel SDK 导出到内存 exporter 后读回。

**实测**——8 个 span（1 + 3 + 4）、根唯一、父子链成立、结束不早于开始、第 2 轮第 1 个 step 同时有 `tool_calls=1` 与 `first_token=true`；会抖的时间戳只断言不打印。

**机制**——一个必须先说清的事实：**`dsh-otel` 发的是 OTLP log 记录，不是 span 也不是 metric**（一条会话事件一条记录，`eventName: "session-log"`）。DSH 里没有 tracer / meter 生产者，也不安装全局 OTel provider。所以 span / metric 是**消费方**的投影，按 OTel GenAI 约定折出，再用真 OTel SDK 导出到内存 exporter 后读回：

| span | 父子 | 时间轴 | 关键属性 |
|:--|:--|:--|:--|
| `dsh.session` | 根 | 首条 → 末条事件 | `dsh.session.events` / `turns` / `steps` / `gen_ai.provider.name` |
| `dsh.turn` | session | `turn/start → turn/end` | `dsh.turn.index` / `steps` / `reason` / `closed` |
| `dsh.step` | turn | `step/start → step/end` | `dsh.step.turn` / `index` / `gen_ai.usage.input_tokens` / `output_tokens` / `tool_calls` / `first_token` |

| 指标（Counter） | 值 | 口径 |
|:--|--:|:--|
| `dsh.session.events` | 32 | 导出的会话事件条数 |
| `dsh.session.turns` | 3 | `turn/start` 与 `turn/end` 配对成功的 turn |
| `dsh.session.steps` | 4 | `step/end` 的条数（与 sessionStats 同一权威事件） |
| `dsh.session.tool_calls` | 1 | `tool/call` 的条数 |
| `gen_ai.usage.input_tokens` | 408 | 已提交 `assistant/message` 的输入累计 |
| `gen_ai.usage.output_tokens` | 90 | 同上，输出侧 |
| `gen_ai.usage.cache_read_tokens` | 0 | 夹具没有缓存桶，按 0 记 |

断言读的是**导出物**而不是中间变量（span 与指标清单见上面实测与 [K14]），且 `turns/steps/output_tokens` 与 `sessionStats` 相等。会抖的时间戳只断言不打印，所以双运行时输出逐行一致。

### 4.3 S8：与 session-stats 的对照

**考点** —— K13

**装配**——同一棵离线树、同一段会话（夹具播的 3 个 turn），不新增装配。

**驱动**——把同一段会话分别过四个视角：`session-stats` 投影、`token-meter` 投影、otel 全量前缀、otel 截断前缀，再逐项对账。

**实测**——四个视角的 turns / steps / token 数字逐项相等；两处口径差（自写折叠 vs 官方投影）如实列出，不抹平。

**机制**——四个视角逐项对账，口径差见下表。

| 指标 | session-stats | token-meter | otel 全量 | otel 截断 | 差在哪 |
|:--|--:|--:|--:|--:|:--|
| `turns` | 3 | — | 3 | 2 | sessionStats 数「至少有一个闭合 step 的 turn」；遥测侧数「`turn/start` 与 `turn/end` 配对」。本段每个 turn 都有 step，所以都是 3 |
| `steps` | 4 | — | 4 | 3 | 两边都以 `step/end` 为权威，逐字相等；截断丢掉最后一个 turn 的 1 个 step |
| 输出 token | `decodeTokens = 90` | `outputTokens = 90` | 90 | 66 | 三方相等：都只累计已提交 `assistant/message` 的 usage；`assistant/attempt` 只贡献记录条数 |
| 输入 token | **无此字段** | `uncachedInputTokens = 408` | 408 | 312 | sessionStats 只报输出侧 |
| 事件条数 | 不报 | — | 32 | 24 | 记录逐事件（含 `assistant/attempt` 等非计数事件），投影按 `type` 过滤 |
| `contextPressure` | 不报 | last-wins | 重算「截断时刻」的压力 | 同 | last-wins 投影**不可**从缺后缀的前缀还原出会话末值 |

三句话读这张表：**能逐字相等的只有一类**——全量前缀下的 `steps`、输出 token、`turns`（当每个 turn 都有 step 时），它们都锚在同一个权威事件上（`step/end` 与已提交 `assistant/message`）；**差得最多的是前缀**——`FEEDBACK_ONLY` 下只有被授权的那段会离开进程，`full - cut` 就是差额（turn 1 / step 1 / 输出 24 / 输入 96），对账时先问「导出覆盖到哪条 seq」；**字段缺席不是零**——sessionStats 没有输入侧、contextPressure 是 last-wins、contextBreakdown 是下一请求的估计，这三样都不能用「导出前缀重算」冒充。

时延类（llmMs / toolMs / ttftMs / E2E）不在对账表里：sessionStats 有这些字段，遥测侧要用同一口径从 span 时间重算，数值随真实抖动变化，只断言 span 时长非负。

上游 `Known Limitations` 里还有三种本示例**刻意不触发**的丢数路径（4MB 单条记录被拒、队列满拒收、传输失败重试耗尽），它们只会让遥测侧计数**小于** sessionStats，方向与截断前缀一致——真实的遥测对账永远要允许 `telemetry ≤ 本地日志`。

### 4.4 实测（本机离线复跑）

```text
本地 collector = 127.0.0.1:<临时端口>/v1/logs（不打印端口：它会变）

=== S6 dsh-otel 会话日志通道（离线，本地 collector）===
会话：3 turn / 4 step（provider=lab-otel，model=scripted，脚本化夹具）
采集策略：session/event 追加流按批 reportSessionLogBatch()（32 条事件）
导出完成：full 通道 1 条记录、cut 通道 1 条记录（两次 shutdown 均已 drain）
  full 通道：1 条记录（32 条事件）→ 8 个 span / 7 个指标
  cut  通道：1 条记录（24 条事件）→ 6 个 span / 7 个指标

=== S7 遥测侧投影：OTel span / metric（内存 exporter 读回）===
span（8 个，instrumentation scope = dsh-lab.perf-metrics.telemetry）：
  dsh.session parent=-           dsh.session.events=32 dsh.session.steps=4 dsh.session.turns=3 gen_ai.provider.name=lab-otel
  dsh.turn    parent=dsh.session dsh.turn.closed=true dsh.turn.index=1 dsh.turn.reason=completed dsh.turn.steps=1
  dsh.turn    parent=dsh.session dsh.turn.closed=true dsh.turn.index=2 dsh.turn.reason=completed dsh.turn.steps=2
  dsh.turn    parent=dsh.session dsh.turn.closed=true dsh.turn.index=3 dsh.turn.reason=completed dsh.turn.steps=1
  dsh.step    parent=dsh.turn    dsh.step.first_token=true dsh.step.index=1 dsh.step.tool_calls=0 dsh.step.turn=1 gen_ai.usage.input_tokens=96 gen_ai.usage.output_tokens=24
  dsh.step    parent=dsh.turn    dsh.step.first_token=true dsh.step.index=1 dsh.step.tool_calls=1 dsh.step.turn=2 gen_ai.usage.input_tokens=120 gen_ai.usage.output_tokens=18
  dsh.step    parent=dsh.turn    dsh.step.first_token=true dsh.step.index=2 dsh.step.tool_calls=0 dsh.step.turn=2 gen_ai.usage.input_tokens=96 gen_ai.usage.output_tokens=24
  dsh.step    parent=dsh.turn    dsh.step.first_token=true dsh.step.index=1 dsh.step.tool_calls=0 dsh.step.turn=3 gen_ai.usage.input_tokens=96 gen_ai.usage.output_tokens=24

遥测场景通过：记录 → span/metric → 与 session-stats 的对账全部成立。
```

离线单测（新增 6 条，全部不需要 key）：

| 测试名 | 钉住的约定 |
|:--|:--|
| `eventFromContent 还原事件信封，缺 seq/time/type 直接抛` | 坏记录不许静默变空事件 |
| `foldTelemetry 折出 session ⊃ turn ⊃ step 三层 span` | 父子关系、时间轴、关键属性 |
| `foldTelemetry 的指标：turn/step/tool-call 与 token 三条累计` | 7 个指标的名字与数值口径 |
| `foldTelemetry 的 turn 口径：没有 step 的 turn 也计入` | 上表第一行口径差的来源 |
| `foldTelemetry 只从已提交的 assistant/message 累计 token` | attempt 只算记录与首 token |
| `flattenOtlpPayload 摊平 OTLP/JSON，decodeOtlpBody 解 gzip` | collector 侧解析能拼回事件 |

## 5 网关限流：有界重试，重试不动就如实跳过

**考点** —— K16

一个必须先说清的边界：**HTTP 429 是网关侧的事实，不是被测系统的缺陷**。本示例量的是 dsh 落日志时就记好的时间戳；网关把请求挡在门外时，日志里根本没有首 token——`sessionStats.ttftSteps` 停在 0，「两条 turn 都记到首 token」这类断言必然失败。对着这种失败去调断言、调阈值，等于把配额问题伪装成指标问题。

所以真实路径有两条独立分支（`src/gateway.ts`，锚点 [K16] 在 `src/index.ts:109`）：

1. **开跑前先探一次**：探测请求自己发一次调用，读状态码与限流响应头。会话日志里不含响应头、适配器也不转发 `retry-after`，只有自己发一次才能把「429 / retry-after」写进跳过原因。探测被挡时，一次真实调用都不会烧进测量段。
2. **每次模型调用挂着有界退避**：装在官方缝 `llm/stream` 瀑布上（`ctx.on('llm/stream', (options, next) => …)`，`next()` 只许调一次，所以重试是重新发起 `ctx.llm.stream(options)`）。重试判据是**首块就是错误 finish**——等价于「一个 token 都还没发出去」。TTFT 的口径是首个非空 delta，一旦有 token 出过适配器就不能重来，否则第二段首字延迟会被算成第一次的 TTFT。

重试策略默认 `attempts=3`（用来区分「瞬时并发限流」与「配额用尽」）、`budget=20s`（超过即按配额问题处理，降级为跳过）、`800ms 起 ×2`、单次封顶 `8s`，端点给了 `retry-after` 就优先听它。轮次小结会标注「本轮重试过 N 次 + 退避合计」——那段等待**计入 TTFT**，不能冒充「第一次就成功」的成绩。

**跳过只对 429 成立**：探测失败若不在 429 上——连不上端点（`status === null`，DNS / TLS / 端口全归这里）、401/403 鉴权、400/404 路由或参数、5xx——一律抛错并以非 0 退出，绝不进跳过分支。理由和整节的前提同向：给「网关挡住」开的这扇门如果连传输失败都放行，真实回归就会被误记成第三方限流，比断言失败危险得多。反向验证可复现：把 `LLM_BASE_URL` 指向 `https://127.0.0.1:9/anthropic`，进程 exit 1 并打印 `开跑前的探测失败，且不是网关限流：网络层失败（连不上端点 / DNS / TLS）…` 与「跳过路径只对 429 成立」这句原话。

**实测**——本机真实 429（端点配额用尽），Node 与 Bun 同结果，`pnpm start` 退出码 0：

```text
跳过真实网关测量：网关侧限流（HTTP 429，retry-after 未提供）——这不是性能不达标，也不是运行时差异
  判定来源：开跑前的一次探测请求
  响应证据：状态码=429  retry-after 原文=未提供  限流相关头=未提供
  重试事实：每次调用最多 3 次尝试（含首次），退避封顶 8.0s、等待合计上限 20.0s；本次已等待 2.4s 仍未通过
  端点原话：{"type":"error","error":{"type":"rate_limit_error","message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"}…（截断：request_id 随请求变）}
PERF_METRICS_SKIPPED gateway=rate-limited code=HTTP_429 status=429 retry-after=none measured_rounds=0/3
```

三条读法：

- **末行是独立终态，不是 OK**：`PERF_METRICS_SKIPPED` 与 `PERF_METRICS_OK` 互斥。跳过既不算通过也不算失败——本仓口径是「量不到不算达标」，所以退出码 0 只说明进程正常收尾，不说明指标达标。
- **被跳过的断言逐条点名**：完整横幅里列出 S1–S5 与跨轮汇总（每行一条），读者一眼知道哪些结论这次没产生；同时列出「仍然有效的结论」——离线遥测 S6–S8、离线单测、本目录的真实调用留档，都不调网关。
- **恢复办法写在脸上**：按端点原话处理（配额 / 套餐 / 换 key），或用 `LLM_BASE_URL` / `LLM_MODEL` 切到另一个端点重跑。

轮级也有同一条路径：探测通过、跑着跑着才被挡时，每一轮先分类再断言——整轮都被限流就跳过该轮（不进断言、不进汇总），出现非限流错误一律 fail loud，不把真缺陷混成「网关限流」。轮级跳过与探测跳过走同一个终态与同一张横幅。要保住的边界由离线断言钉住（`src/gateway.test.ts`，7 条）：失败码分类（限流与 5xx 可重试、鉴权与参数错不重试）、`retry-after` 解析、退避口径（指数递增 / 单次封顶 / `retry-after` 优先）、「首块不是错误 finish 就不重试」、429 在次数与预算内重试后放行、从事件流里认出以错误收尾的 turn、以及「跳过只对 429 成立」（传输失败 / 401 / 403 / 400 / 404 / 500 / 503 一律 false）。

## 6 运行

```bash
cd examples/D16-dsh-perf-metrics-demo
pnpm install             # 25 依赖精确 pin
#
pnpm run telemetry       # 离线：S6–S8，不需要 key
pnpm run telemetry:bun   # Bun：除首行 runtime 标识外逐行一致
#
cp .env.example .env     # 填入 LLM_API_KEY / LLM_BASE_URL / LLM_MODEL / LLM_VENDOR
pnpm start               # 真实调用：默认 3 轮，末行 PERF_METRICS_OK；网关限流时末行 PERF_METRICS_SKIPPED（见第 5 节）
pnpm run start:bun
#
pnpm run typecheck && pnpm test && pnpm run test:bun   # 34 pass / 0 fail（离线）
```

缺 key 时入口在 boot 之前就抛，报错首行逐字（本机实跑）：

```text
Error: 缺少 LLM_API_KEY：本示例只跑真实模型调用，指标必须来自真实的流。复制 .env.example 为 .env 并填入 key 后重跑。
```

真实调用路径的实测留档在 [runtime-out-node.txt](runtime-out-node.txt) 与 [runtime-out-bun.txt](runtime-out-bun.txt)（Node 26.12.1 / Bun 1.4.4，MiniMax 官方端点，数值非确定）。第 3 节的四段实测取自这份留档，跨轮汇总部分：

```text
── 轮 1/3（会话 perf-metrics-r1-mwnhi4pw）──
turn 1：短回答
turn 2：约 300 字短文（ITL 样本）
轮 1 小结：短TTFT=1.3s  长TTFT=596ms  长ITL P50=19ms P99=142ms（122 样本）  TPOT=18.8ms/token  E2E 短=1.9s 长=4.6s（对账通过）

── 轮 2/3（会话 perf-metrics-r2-mwnhi9qq）──
turn 1：短回答
turn 2：约 300 字短文（ITL 样本）
轮 2 小结：短TTFT=744ms  长TTFT=534ms  长ITL P50=19ms P99=151ms（104 样本）  TPOT=17.8ms/token  E2E 短=1.5s 长=3.5s（对账通过）

── 轮 3/3（会话 perf-metrics-r3-mwnhidk9）──
turn 1：短回答
turn 2：约 300 字短文（ITL 样本）
轮 3 小结：短TTFT=632ms  长TTFT=703ms  长ITL P50=21ms P99=447ms（84 样本）  TPOT=17.6ms/token  E2E 短=1.3s 长=3.2s（对账通过）
```

双运行时对照（各 3 轮独立真实调用，非确定；两次运行相隔几分钟，网关状态不同，TTFT 中位数不可直接互比）：

| 量（中位数 [极差]） | Node 26.12.1 | Bun 1.4.4 |
|:--|:--|:--|
| 短TTFT | 744ms [632ms–1.3s] | 872ms [545ms–9.0s] |
| 长TTFT | 596ms [534–703ms] | 515ms [473–658ms] |
| 长ITL P50 | 19ms [19–21ms] | 25ms [21–26ms] |
| 长ITL P99 | 151ms [142–447ms] | 411ms [125–560ms] |
| TPOT | 17.8 [17.6–18.8] ms/token | 24.9 [16.7–54.4] ms/token |
| 长ITL 样本数逐轮 | 122 / 104 / 84 | 87 / 103 / 86 |
| S2 交叉校验 | 每轮成立 | 每轮成立 |
| S5 deriveTurnTokenUsage | 精确数 ×2（total 230 / 344） | 精确数 ×2（total 223 / 360） |

两个值得注意的事实：**交叉校验每轮都成立**（三个等式见 S2 断言）；**TTFT 的大头在 provider 侧**——Bun 本次短 TTFT 从 545ms 到 9.0s，而长 ITL P50 的极差只有 5ms，跨运行时比较只看 ITL P50 与 TPOT（同量级）；ITL 样本数逐轮随机，比分布用 P50 不用均值。

## 7 文件与验证

```text
D16-dsh-perf-metrics-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 25 依赖 + 3 dev，版本 pin 死；tsconfig 只做类型检查
├── cordis.yml                 # []：根配置留空
├── cordis.patch.yml           # 真实模型路径：13 行装配清单
├── cordis.telemetry.patch.yml # 离线遥测路径：13 行装配清单
├── .env.example               # 真实调用的变量模板（遥测不用）
├── runtime-out-node.txt / runtime-out-bun.txt  # 真实调用留档（非确定）
├── diagrams/                  # 同心结构、时序、采集管线（各含 SVG / HTML / IR）
└── src/
    ├── index.ts               # 探测 → 多轮测量 + S1–S5 + 跨轮汇总，跳过时打印横幅（461 行）
    ├── gateway.ts             # 限流探测 / 有界退避重试（llm/stream 瀑布）/ 跳过证据（430 行）
    ├── gateway.test.ts        # 6 个离线断言（重试判据、退避、retry-after、预算、跳过分类）
    ├── metrics.ts             # ITL / step / turn 纯函数折叠（187 行）
    ├── metrics.test.ts        # 9 个离线断言（含 deriveTurnTokenUsage 两态）
    ├── env.ts                 # 手写 .env 加载器
    ├── telemetry*.ts          # S6–S8：入口 / collector / 投影 / 导出 / 6 条断言
    └── plugins/
        ├── anthropic-compat/  # 自写适配器第三份同源副本 + 13 个单测
        └── telemetry-fixture.ts  # 脚本化适配器 + telemetry_mark（离线夹具）
```

按顺序验证：`pnpm install` → `pnpm run telemetry`（末行「遥测场景通过」，S6–S8 与 4.4 节逐字一致；`telemetry:bun` 只差首行 runtime 标识）→ `pnpm test` / `pnpm run test:bun` 各 34 pass / 0 fail（离线）→ `pnpm run typecheck` 无输出、退出码 0。无 key 时 `pnpm start` 按上面的报错首行 fail-loud；有 key 且网关可用时末行 `PERF_METRICS_OK`；被限流时末行 `PERF_METRICS_SKIPPED …`（退出码仍为 0，跳过不是通过，见第 5 节）。

`.gitignore` 覆盖 `node_modules/`、`.dsh-home/`、`.env`；遥测场景会在 `.dsh-home/` 下落会话，删掉即复位。

## 8 延伸阅读

本示例只从外部读指标；采集与折叠的实现分别在 [agent-loop 包](../../sources/deepseek-harness/packages/core/agent-loop/src/index.ts)（assistant-stream 两层结构）、[llm 包](../../sources/deepseek-harness/packages/llm/llm/src/index.ts)（`LlmAdapter` 与 chunk 打包）、[token-meter 包](../../sources/deepseek-harness/packages/llm/token-meter/src/index.ts)（四个投影与 `turn-usage.ts`），遥测通道本身见 [otel 包](../../sources/deepseek-harness/packages/telemetry/otel/src/index.ts)。

## 9 本篇不覆盖

本示例刻意只做「指标 + 遥测对账」，下面这些**故意不演**：

- **`session-telemetry` 接缝与 `session-telemetry-otel` 后端**：反馈授权前缀、`sessionTelemetry/record` 脱敏 waterfall、匿名身份、`shutdownTimeoutMillis` 外部 deadline 都由 `packages/session/session-telemetry*` 拥有；本篇只消费 `dsh-otel` 的通道，把「授权」简化成一条截断边界。
- **真实 OTLP collector / 后端**：本机 collector 只实现 `/v1/logs` 的 JSON 与 gzip，不做鉴权头、TLS、traces/metrics 端点与退避重试；产品分析通道（`product-telemetry-otel`）与宿主面也不在本文。
- **span / metric 的 schema 归属**：`dsh.session` / `dsh.turn` / `dsh.step` 与 `gen_ai.usage.*` 是本示例按 OTel GenAI 约定起的名字，不是上游保证的契约——上游没有任何 span / metric 生产者。
- **真实模型下的时延归因**：TTFT / E2E 的方差在 provider 侧，跨轮比较口径见 §1.5 与 [D04 篇](../D04-dsh-llm-adapter-demo/README.md)；trajectory 单条消息的五个 token 数见 [D07 篇](../D07-dsh-trajectory-probe-demo/README.md)。
- **压缩 / 重试 / 图片外置对 token 的影响**：`compaction`、`llm-retry`、`image-offload` 不在本示例的装配里，见 [D20 篇](../D20-dsh-reliability-demo/README.md)。
- **网关侧的配额治理**：本示例只做「有界重试 + 如实跳过」——不做多 key 轮换、不做排队等配额恢复、不预测可用时间；限流原因与恢复办法以端点原话为准，见第 5 节。

## 10 小结

- 时延与 token 指标是**日志事实的折叠**，不是调用路径上的计时器：sessionStats 与 token-meter 各一行装配，快照一次读四个键；
- 官方没覆盖的口径（ITL 分布、turn 级 E2E）用纯函数从同一条事件流补齐，交叉校验断言保证与官方投影逐字对齐——自写统计不引入第二套口径；
- token 统计三层各司其职：tokenUsage 管会话累计，contextPressure / contextBreakdown 管「上下文多大、由什么组成」，deriveTurnTokenUsage 管「这一 turn 精确花了多少」——后者可证明才给数，缺失与冲突一律返回空；
- 上报缺失如实呈现：适配器只转发端点实测（报过 cache 桶才补 0），缺桶的 turn 精确折叠返回空，可证明路径由离线测试钉住；
- 真实 provider 的时延指标要多轮测量才可比：每轮独立会话、每轮口径对账，跨轮中位数与极差才是客观口径；运行时差异看 ITL P50 与 TPOT，不看 TTFT；
- 遥测侧的口径是**对账**出来的：全量前缀能把 `steps` 与输出 token 逐字还原，`turns` 的计数依据、输入侧字段缺席、contextPressure 的 last-wins 是三处必须解释的口径差；span / metric 由消费方折出，闭环离线可复现；
- 网关限流有自己的终态：首块失败才重试（有界退避、听 `retry-after`），重试耗尽就打印横幅点名被跳过的断言、末行 `PERF_METRICS_SKIPPED`——**跳过既不算通过也不算失败**。

兄弟示例：[D04](../D04-dsh-llm-adapter-demo/README.md)（适配器的解析与映射、真实调用）、[D07](../D07-dsh-trajectory-probe-demo/README.md)（trajectory 折叠渲染与 token 对账）、[D06](../D06-dsh-session-demo/README.md)（会话事件流本身）、[D15](../D15-dsh-chat-demo/README.md)（完整交互终端）。
上一篇：[D15 · dsh 的 chat 示例](../D15-dsh-chat-demo/README.md) ｜ 下一篇：[D17 · scope 的两级隔离：注册视图与事件路由](../D17-dsh-scope-demo/README.md)
