# D20 · 三条可靠性策略：重试、超时、压缩

本示例把 `llm-retry`、`tool-call-timeout-policy` 与 compaction 的三个 provider 从「装配了」推进到「**被触发过、且数字可对照**」：每条策略被一段脚本化故障序列打中一次，验收断言落在会话日志与 token-meter 上。全部离线——模型侧只有自写的脚本化适配器，不需要 `LLM_API_KEY`。

> **先跑起来**
>
> ```bash
> cd examples/D20-dsh-reliability-demo
> pnpm install
> pnpm start          # 打印三条策略：重试/退避、工具超时、三 provider 压缩 + 跑 6 条断言
> ```
>
> **学完你能** —— 给一条工具调用装上超时与重试，并为长上下文选一个压缩 provider。
> **前置** —— D02、D14（工具管线与护栏）；全程离线，不需要 key。

![D20 · 三条可靠性策略：各打中一次故障序列，数字可对照](diagrams/reliability-policies.svg)

交互版：[reliability-policies.html](diagrams/reliability-policies.html) · IR 源：[reliability-policies.architecture.json](diagrams/reliability-policies.architecture.json)

三条策略回答三个不同的问题，所以按「它动了什么」而非包名分节：

| 策略 | 出问题时 | 谁做决定 | 留下什么 |
|:--|:--|:--|:--|
| `llm-retry` | 模型请求失败 | **provider 路由**（`LlmAdapter.providerRetryPolicy()`） | `llm/retry` + `llm/retry-started` 两条日志事件 |
| `tool-call-timeout-policy` | 工具调用超过预算 | **工具自己声明的 `timeoutMs`** | 一条 `isError` 的 `tool/result`，`error.code = TOOL_TIMEOUT` |
| `compaction` 三 provider | 上下文压力/明确要求 | **backend 自己** | `compaction/*` / `image/offload` 事件 + 一次 surface 变更 |

> **引用口径**：`packages/...` 相对本仓快照 `sources/deepseek-harness` @ `dsh-v0.3.0-rc.2`。输出不含随机 id 与临时路径，Node/Bun 除首行 `runtime = …` 外逐行一致。

## 0 知识点清单

本篇 十三 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 决定权在别处：重试策略由**路由自带**（`providerRetryPolicy()`），`llm-retry` 插件自己没有任何配置 | 第 1 节 · `examples/D20-dsh-reliability-demo/src/plugins/scripted-adapter.ts:49` |
| K2 | `jitterRatio: 0` 是刻意的：抖动会让退避序列无法断言，而退避序列正是这条策略最值得看的东西 | 第 1 节 · `examples/D20-dsh-reliability-demo/src/plugins/scripted-adapter.ts:51` |
| K3 | 不可重试的失败码一次都不重试：策略让给下游，错误照旧上浮（`turn/end` 仍是 error，失败码仍是 `HTTP_400`） | 第 3 节 · `examples/D20-dsh-reliability-demo/src/scenarios/retry.ts:101` |
| K4 | 重试的唯一可观测痕迹是会话日志：`llm/retry`（退避前落、durable）、`llm/retry-started`、`turn/end` | 第 3 节 · `examples/D20-dsh-reliability-demo/src/scenarios/retry.ts:48` |
| K5 | 装配的唯一来源：`cordis.patch.yml` + `boot()`——场景代码里没有一处 `ctx.plugin()` | 第 2 节 · `examples/D20-dsh-reliability-demo/src/harness.ts:34` |
| K6 | 观测点集中在一处：写入方只有工具插件，读取方只有场景与测试 | 第 2 节 · `examples/D20-dsh-reliability-demo/src/seam.ts:26` |
| K7 | 协作式超时的工具侧只有两件事：声明 `timeoutMs`、承诺遵守 `exec.signal` | 第 4 节 · `examples/D20-dsh-reliability-demo/src/plugins/reliability-tools.ts:33` |
| K8 | 工具侧只等 abort：signal 一到就 resolve，工具**自己**收敛，策略随后替换结果 | 第 4 节 · `examples/D20-dsh-reliability-demo/src/plugins/reliability-tools.ts:59` |
| K9 | `TOOL_TIMEOUT` 既是 deadline 的分类码，也是替换结果的 `error.code`；turn 仍以 completed 收尾 | 第 4 节 · `examples/D20-dsh-reliability-demo/src/scenarios/timeout.ts:84` |
| K10 | 「压缩前后」统一用 token-meter 量：它是重放式折叠，三个 provider 的差异落在同一个口径上 | 第 5 节 · `examples/D20-dsh-reliability-demo/src/scenarios/compaction.ts:108` |
| K11 | pruner 是原地替换：surface 条目数不变，除 tool-result 那条外其它派生消息逐条相同 | 第 5 节 · `examples/D20-dsh-reliability-demo/src/scenarios/compaction.ts:169` |
| K12 | image-offload 的真实触发链是**请求失败**：外置不改消息内容，只给图片块标 `offloaded: true` | 第 5 节 · `examples/D20-dsh-reliability-demo/src/scenarios/compaction.ts:211` |
| K13 | basic 替换整段历史：条目数 = before − shadowed + 1，落一条 checkpoint 源的 user 消息 | 第 5 节 · `examples/D20-dsh-reliability-demo/src/scenarios/compaction.ts:272` |

## 1 机制：决定权在别处，插件只把决定变成可重放的事实

**考点** —— K1

`llm-retry` 自己**没有任何配置**——`Config` 是空对象，并显式拒绝 `retryPolicy` 键（`llm-retry/src/index.ts:30-37`：`retryPolicy belongs under each provider configuration`）。策略写在适配器里：

```ts
const RETRY_POLICY: ResolvedRetryPolicy = Object.freeze({
  mode: 'normal' as const,
  maxRetries: 2,
  retryableCodes: Object.freeze(['RATE_LIMIT', 'TIMEOUT']),
  initialDelayMs: 5,
  maxDelayMs: 20,
  jitterRatio: 0,
})
```

出处：`examples/D20-dsh-reliability-demo/src/plugins/scripted-adapter.ts:54-61`（锚点 [K1] 在 :49）

三条策略同一个形状——决定权分别在 `providerRetryPolicy()`（`llm/src/index.ts:238`，校验冻结在 `retry-policy.ts:155`）、工具声明的 `timeoutMs` 与压缩 backend；`jitterRatio: 0` 是刻意的，否则退避序列无法断言。

## 2 装配：一条工具链 + 三个策略插件

**考点** —— K5、K6

装配全在 `cordis.patch.yml`（`cordis.yml` 留空 `[]`，`boot()` 加载，同 [D01](../D01-dsh-boot-demo/README.md)）。相比 [D15](../D15-dsh-chat-demo/README.md) 的 89 行全量装配，这里只留策略真正需要的那条链：

| 行 | 角色 |
|:--|:--|
| `timer` / `system-prompt` / `tools` / `tool-registry-native` | 工具管线四行底 |
| `session` / `session-projection` / `agent` / `llm` / `agent-loop` | 真实 turn 五件套 |
| `token-meter` | 压缩三 provider 共用的重放式计价 |
| `llm-retry` / `timeout-policy` | 策略 1（`agent/request-error`）/ 策略 2（`tools/execute` 包装） |
| `compaction-basic` / `compaction-image-offload` / `tool-result-pruner` | 策略 3：三个 backend |
| `scripted-adapter` / `reliability-tools` | 自写故障源（适配器 + 两个道具工具） |

两处配置决定「能不能被触发」：`compaction-basic` 带 `auto: false`（走手动 `compactNow()`，与 `/compact` 同路），pruner 的预算从默认 `8192/4096/1024` 调小（`compaction-tool-result-pruner/src/config.ts:9-13`）——默认值对 40 行日志永远不会触发：

```yaml
    - id: tool-result-pruner
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
      config:
        thresholdChars: 400
        headChars: 80
        tailChars: 80
```

出处：`examples/D20-dsh-reliability-demo/cordis.patch.yml:68-73`

## 3 场景①：llm-retry —— 2 次可重试失败 + 1 次成功

**考点** —— K2、K3、K4

**装配**——策略插件无配置，故障序列写在适配器的 `retry-ok` 路由里（第 1 次 `RATE_LIMIT`、第 2 次 `TIMEOUT`、第 3 次成功）：

```yaml
    - id: llm-retry
      name: '@deepseek-ai/dsh-llm-retry'
```

出处：`examples/D20-dsh-reliability-demo/cordis.patch.yml:47-48`

**驱动**——跑一次 turn；观察点全部来自会话日志，不看插件内部状态：

```ts
const retry = await runRetryScenario(ctx)
console.log(`失败码序列：${retry.failureCodes.join(' → ')}`)
console.log(`llm/retry × ${retry.retryEvents}，退避：${retry.backoffMs.join('ms → ')}ms`)
console.log(`llm/retry-started × ${retry.retryStarted}`)
```

出处：`examples/D20-dsh-reliability-demo/src/index.ts:43-46`

**实测**：

```text
=== S1 llm-retry：2 次可重试失败 + 1 次成功 ===
失败码序列：RATE_LIMIT → TIMEOUT
   …（略）
最终回答：第 3 次尝试成功：前两次瞬时故障已被重试策略吸收。
turn/end = completed
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 4–9 行）

**机制**——三件事都可断言：次数（2 次退避、2 次重发、第 3 次成功）、退避序列（`5ms → 10ms` = `initialDelayMs × 2^0`、`× 2^1`，`llm-retry/src/index.ts:59` 的 `localDelay()`）、最终结果（assistant 文本 + `turn/end = completed`）。判策略与算序号在 `recover()`（`:190`），`maxRetries` 用尽后让给下游（`:220`）。事件顺序是设计的一部分：退避**前**先落 `llm/retry`（`:184`，durable），等待结束再落 `llm/retry-started`（`:186`）——崩溃后重放能看到「已经决定要重试」。循环侧：step 内派发 `agent/request-error`（`agent-loop/src/agent.ts:555`），非 retry 抛 `LlmError`（`:567`），retry 则 `continue` 重发同一 step（`:569`）。

### 3.1 同一策略遇 4xx：一次都不重试

**考点** —— K3

只换故障码——适配器 `retry-4xx` 路由每次都抛 `HTTP_400`（`status: 400`）。驱动与上面同构，`runNonRetryableScenario(ctx)` 后打印 `llm/retry` 次数与 `turn/end`。

**实测**：

```text
=== S1b llm-retry：HTTP_400（不可重试）===
llm/retry × 0
turn/end = error
```

`HTTP_400` 不在 `retryableCodes` 里 → `recover()` 走 `:212` 的 `next()`（**不重试的唯一出口**）→ 下游返回 `undefined` → agent-loop `:567` 抛 `LlmError.fromFailure()` → `turn/end.reason.error.code` 仍是 `HTTP_400`（断言逐字比对）。

## 4 场景②：tool-call-timeout-policy —— 协作式取消

**考点** —— K7、K8、K9

**装配**——策略是 `tools/execute` 上的包装器，预算由工具自己声明：

```yaml
    - id: timeout-policy
      name: '@deepseek-ai/dsh-tool-call-timeout-policy'
```

出处：`examples/D20-dsh-reliability-demo/cordis.patch.yml:51-52`

`hang_tool`（`examples/D20-dsh-reliability-demo/src/plugins/reliability-tools.ts`）声明 `timeoutMs: 60`，且**只在 `exec.signal` 中止时返回**；适配器第 1 个 step 调它，第 2 个 step 给最终回答。

**驱动**——只打印「是否收到 abort」与声明预算；实测毫秒数会抖动，不做双运行时逐行对照：

```ts
// 只打印"是否收到 abort"与声明预算：实测毫秒数会抖动，不适合做双运行时逐行对照。
console.log(`工具收到 abort：${timeout.toolSawAbort}（声明预算 ${timeout.declaredTimeoutMs}ms）`)
console.log(`tool/result 错误码：${timeout.toolErrorCode}`)
console.log(`模型可见结果：${timeout.toolResultText}`)
console.log(`step 数：${timeout.steps}，turn/end = ${timeout.turnEnd}`)
```

出处：`examples/D20-dsh-reliability-demo/src/index.ts:61-65`

**实测**：

```text
=== S2 tool-call-timeout-policy：超时取消工具调用 ===
工具收到 abort：true（声明预算 60ms）
   …（略）
step 数：2，turn/end = completed
最终回答：工具超时已被策略替换为 TOOL_TIMEOUT，本 step 正常收尾。
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 15–20 行）

**机制**——工具侧只有声明预算与等待 abort 两行（`examples/D20-dsh-reliability-demo/src/plugins/reliability-tools.ts`）：

```ts
        await new Promise<void>((resolve) => {
          if (exec.signal.aborted) return resolve()
          exec.signal.addEventListener('abort', () => resolve(), { once: true })
        })
```

出处：`examples/D20-dsh-reliability-demo/src/plugins/reliability-tools.ts:61-64`（锚点 [K8] 在 :59）

策略侧（`guard/timeout-policy/src/index.ts`）：注册 `tools/execute` 包装器（`:55`），从工具定义读预算、没有预算就原样 `next()`（`:57`），`using d = deadline(exec.signal, timeoutMs, TOOL_TIMEOUT)`（`:61`），把派生 deadline 的 signal 换到 `exec.signal` 上再委派（`:66-67`），**只有自己这一层 deadline 赢时**才用 `toolTimeoutResult()` 替换（`:73-74`），`finally` 里恢复上游 signal（`:77-79`）。`TOOL_TIMEOUT` 既是 deadline 分类码也是替换结果的 `error.code`（`:25`）；`deadline()` / `timeoutOf()` 在 `util/timeout/src/index.ts:99` / `:206`，声明入口是 `defineTool({ timeoutMs })`（`core/tools/src/schema.ts:503`，`:575` 校验为正有限数）。

这条策略是**协作式**的：工具声明预算并承诺遵守 `exec.signal`，包装器只给这个承诺上闹钟。所以它**不** race 工具 Promise、**不** kill 工具——它 `await next()` 等工具自己收敛。推论：工具不理会 signal 就会一直等（反向验证表第 2 行把它改坏，验收 2 立刻变红）；它不改 turn 的取消信号；`tools/post-execute` 的监听器看不到这个临时 signal。

## 5 场景③：compaction 三 provider —— 压缩前后对照

**考点** —— K10、K11、K12、K13

**装配**——三个 backend 共用一个 `token-meter`（重放式折叠，压缩前后都用它量）；三个 backend 里只有图片外置不需要配置：

```yaml
    # token-meter 是压缩三provider 的计价基础：压缩前后都要用它量。
    - id: token-meter
      name: '@deepseek-ai/dsh-token-meter'
```

出处：`examples/D20-dsh-reliability-demo/cordis.patch.yml:36-38`

**驱动**——三组输入各跑一次，每次都在「该策略起作用的那一刻前后」各量一次：

```ts
console.log('\n=== S3a compaction-tool-result-pruner：只裁 tool-result ===')
const pruner = await runPrunerScenario(ctx)
console.log(`token：${pruner.tokensBefore} → ${pruner.tokensAfter}（-${pruner.tokensSaved}）`)
```

出处：`examples/D20-dsh-reliability-demo/src/index.ts:70-72`

S3b / S3c 同构：`runImageOffloadScenario(ctx)` 走 `image-overflow` 路由、`runBasicScenario(ctx)` 走 `compact` 路由。

**实测**：

```text
=== S3a compaction-tool-result-pruner：只裁 tool-result ===
token：672 → 202（-470）
surface 条目：5 → 5；其它节点未动：true
被裁的条目：1 条，单条 tool-result 字符 2079 → 199（head+marker+tail）
compaction/prune × 1
```

```text
=== S3b compaction-image-offload：外置最旧的图片 ===
token：3425 → 247（-3178）
被外置的 user 消息自身：3323 → 131 token
image/offload：1 个节点 / 2 个图片出现位置
surface 条目：2 → 3（只多一条 assistant 消息）
```

```text
=== S3c compaction-basic：摘要替换一段历史 ===
token：671 → 305（-366）
surface 条目：5 → 3（阴影 3 条）
compaction/start=1 summary=1 end=1
checkpoint 源：true；摘要首行：## Primary Request and Intent
```

三行**不能横向相加、也不是同一份语料**：before/after 是「该策略下手处」的前后边界（image-offload 的 before 取自失败点、after 取自重投成功的收尾；basic 的 before 是 turn 结束后、after 是摘要落地后）。输出没打印的量只有两处：basic 被遮蔽分片的 `shadowedTokenCount` 555，以及 image-offload 两个图片位置合计释放的 3192 视觉 token。

**机制**——三个入口与触发路径各不相同：`tool-result-pruner` 走 `ctx.toolResultPruner.pruneSession(session)`（`compaction-tool-result-pruner/src/index.ts:136`），模型无关；`compaction-image-offload` 监听 `agent/request-error`（`compaction-image-offload/src/index.ts:27`）；`compaction-basic` 走 `ctx.compaction.compactNow()`（`compaction-basic/src/index.ts:407`）。共享契约在 `compaction/src/index.ts`：`CompactionEngine`（`:119`）只规定三个操作（`compactIfNeeded` `:136`、`compactNow` `:162`、`compactRegion` `:187`），替换节点必须用 `compactCheckpointSource()`（`checkpoint.ts:33`）打标，判定用 `isCompactCheckpointSource()`（`checkpoint.ts:49`）。

- **pruner** 是**原地替换**：`surfaceOp: { op:'replace', startSeq: seq, endSeq: seq }`，文字按 Unicode code point 切成 head + `PRUNE_MARKER` + tail（`:83`），并在替换前同步追加一条 `compaction/prune` 影子计价事件（`:160`），让纯消费者不必持状态就能减掉被遮蔽节点的价格。断言里「其它节点未动」是逐条比对 `session.deriveMessages()` 的角色 + 文本（只有 `tool:` 那条允许不同）。
- **image-offload** 的真实触发链是**请求失败**，不是压缩命令：适配器（`image-overflow` 路由）第 1 次抛 `LlmError(..., 'IMAGE_OFFLOAD_REQUIRED', { offloadImages: 2 })`（码定义 `llm/src/error.ts:233`）→ backend 匹配（`compaction-image-offload/src/index.ts:28`）→ `offloadOldestImages()`（`image-offload.ts:16`）选出最旧的 2 个 → 落 `image/offload` → 返回 `{ kind:'retry' }`，agent-loop 重投同一 step。外置**不改消息、不改内容块**，只给图片块标 `offloaded: true`（`project-message.ts:13`），此后请求由 `projectOffloadedImages()` 换成占位文本（`llm/src/content.ts:109`）。所以「token 降了」必须靠路由计价：适配器实现 `imageRequestPricing()`（`llm/src/index.ts:251`），未外置记 `1600` 视觉 token，外置后记 0——token-meter 在 `packages/llm/token-meter/src/route-pricing.ts:32` / `:63` 按此口径重算。
- **basic** 的五步全在日志里：选区间（`compaction-basic/src/region.ts:117`，保留尾节点、不切断 tool-call/result 对）→ `compaction/start`（durable 锁）→ 一次 `ctx.llm.stream({ purpose:'compaction' })` 摘要（`summarizer.ts:120`）→ `compaction/summary` + 一条 `surfaceOp:{op:'replace'}` 的 user 消息（`region.ts:471`）→ `compaction/end`。摘要不比分片更小就直接失败（`region.ts:419`），反向验证表第 4 行用的就是这条。

## 6 验收 → 测试名，以及「断言能变红」

**考点** —— K3、K9、K11、K13

四条验收与 `examples/D20-dsh-reliability-demo/src/scenarios/reliability.test.ts` 的测试名一一对应：`验收1`（重试次数/退避/结果）、`验收1b`（HTTP_400 不重试，turn error）、`验收2`（工具收到 abort，turn 继续）、`验收3a/3b/3c`（三 provider 的 token 与条目可比较）。

按 CONTRIBUTING §3，逐条把被测行为改坏一次、确认断言失败、再改回：

| 改坏什么 | 观察到的失败 |
|:--|:--|
| `retryableCodes` 去掉 `RATE_LIMIT` | `断言失败：可重试失败应安排 2 次重试，实际 0`（验收 1） |
| `hang_tool` 不理会 `exec.signal`、直接返回 | `断言失败：工具必须在 timeout 后收到 abort（协作式取消）`（验收 2） |
| pruner `thresholdChars: 400 → 40000` | `断言失败：应只修剪 1 条 tool-result，实际 0`（验收 3a） |
| 摘要文本放大 8 倍（超过被遮蔽分片的价格） | `ManualCompactionError: … could not produce a smaller summary`，cause 是 `summary is not smaller than the shadowed content (796 estimated framed tokens >= 555)`（验收 3c） |

## 7 运行

```bash
cd examples/D20-dsh-reliability-demo
pnpm install             # @deepseek-ai/* 依赖（含自动安装的 peer）
#
pnpm start               # Node：node --import tsx/esm src/index.ts，末行 RELIABILITY_OK
pnpm run start:bun       # Bun：bun src/index.ts，除首行 runtime 标识外逐行一致
#
pnpm run typecheck       # tsc -p tsconfig.json
pnpm test                # node --import tsx/esm --test src/**/*.test.ts
pnpm run test:bun        # bun test src/**/*.test.ts
```

`pnpm start` 的实测输出（Node 26.13.1；`$ …` 回显已略去）= 首两行 + 第 3～5 节的六段实测 + 末尾三行： （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

```text
runtime = node v26.13.1
装配完成：providers=lab-relay
……
工具现场：hang_tool 调用 1 次

RELIABILITY_OK
```

（`工具收到 abort` 那行刻意不打印实测毫秒数：60/61ms 的双运行时抖动会让「逐行一致」变成噪声；实测值在报告对象 `abortAfterMs` 里，由测试的区间断言管。）

读历史的口径：走 `session/event` 订阅取事件序列（`examples/D20-dsh-reliability-demo/src/harness.ts` 的 `captureSession()`）、`session.deriveMessages()` 取当前 surface；同步读的三个旧入口（`eventAt` / `snapshotEvents` / `ownEvents`）已被 rc.5 标成 `@deprecated`，示例代码一个不用。<!-- check-deprecated:allow -->

## 8 文件与验证

```text
D20-dsh-reliability-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 依赖、双运行时脚本；tsconfig 只做类型检查
├── cordis.yml            # []：根配置留空
├── cordis.patch.yml      # 唯一装配清单：13 行
├── src/
│   ├── index.ts          # 场景驱动：只编排与打印，断言在 scenarios/*.ts
│   ├── harness.ts        # bootHarness / captureSession / assert
│   ├── seam.ts           # 观测点：工具插件写、场景与测试读
│   ├── plugins/          # scripted-adapter（故障源 + providerRetryPolicy）｜reliability-tools（hang_tool / big_output）
│   └── scenarios/        # retry.ts ｜ timeout.ts ｜ compaction.ts ｜ reliability.test.ts
```

按顺序验证（命令见第 7 节）：`pnpm test` / `test:bun` 各 6 个用例全过，`pnpm start` 末行 `RELIABILITY_OK`。

示例不依赖任何环境变量、端口或外部服务，安装完即可离线跑通（Node ≥22.18 / Bun ≥1.4.5）。

## 9 延伸阅读

三条策略的源码：[guard 包](../../sources/deepseek-harness/packages/guard/timeout-policy/src/index.ts)（超时与重复提醒）、[llm 包](../../sources/deepseek-harness/packages/llm/llm/src/index.ts)（重试与压缩的触发面）；会话日志的读取与投影见 [D06 篇](../D06-dsh-session-demo/README.md) 与 [D16 篇](../D16-dsh-perf-metrics-demo/README.md)。

## 10 本篇不覆盖

- **真实 provider 的重试语义**：429 `Retry-After` 优先于本地退避、超过 `maxDelayMs` 直接放弃（`llm-retry/src/index.ts:224-235`）——脚本化适配器不返回 `Retry-After`。
- **`mode: 'always'` 的无界重试**（`retry-policy.ts:50`）与「下游重试成功则采纳」（`llm-retry/src/index.ts:197-211`）。
- **`compaction-basic` 的自动路径**：`agent/pre-step` 压力压缩（`compaction-basic/src/index.ts:157`）、模型切换压缩（`:183`）、`CONTEXT_WINDOW_EXCEEDED` 恢复（`:213`），以及 `resolveCompactSpec()`（`config.ts:153`）的阈值缩放。
- **`compaction-image-offload` 的摘要侧分支**（`compaction/summary-error`，`compaction-image-offload/src/index.ts:33`）。
- **pruner 与 spill / 超长单块的边界**：`thresholdChars` 默认值、多字节码点跨块切分、`tailChars: 0` 的退化情况。
- **工具超时的其它形态**：外层嵌套 deadline 的「读到 undefined 当成上游取消」分支（`timeout-policy/src/index.ts:18-24` 注释）、并行工具批里多工具同时超时。
- **相邻主题**：工具管线本身（`tools/pre-execute`、`post-execute`、`toolOrder`）见 [D02](../D02-dsh-tool-pipeline-demo/README.md)；上下文计量与溢写见 [D03](../D03-dsh-context-demo/README.md)；turn/step 与取消见 [D05](../D05-dsh-agent-loop-demo/README.md)；适配器契约见 [D04](../D04-dsh-llm-adapter-demo/README.md)。

## 11 小结

三条策略共享一个形状：**决定权在别处，插件只执行**。看懂这一点，「挂上了但没演」的清单才有可执行的验收方式：**找到那个决定权，注入一次它必须处理的失败，然后断言留下的数字。**
上一篇：[D19 · 配置命名空间：settings 表单、schema 校验与 volatile 热重载](../D19-dsh-settings-demo/README.md) ｜ 下一篇：无（本系列最后一篇）
