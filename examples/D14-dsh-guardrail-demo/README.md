# D14 · dsh 的 guardrail 示例

本示例把一个自写安全护栏插件从「观察 + 脱敏」写到完整策略面：`allow` / `deny` / `ask` / `cancel` 四种决定，外加官方 `ctx.tools.guard()` 作对照；再补上 `guard` 组另外两个常被误当成「同一类决定」的策略——工具预算超时与重复调用提醒。全部装配在 `cordis.patch.yml` 的 15 行里，boot 后全程在位，代码里没有一处 `ctx.plugin()`。**全程离线**：S1–S5 用 `tools.ts` 的 `executeTool` / `callTool` 批接口直接驱动真实管线，S6 走 `tools/execute` 包装，S7 由脚本化 `LlmAdapter` 驱动一个真实 turn，三者都不需要 key。

配套源码：[llm 包](../../sources/deepseek-harness/packages/llm/llm/src/index.ts)（请求管线三段 waterfall）、[tools 包](../../sources/deepseek-harness/packages/core/tools/src/index.ts)（`ToolExecution` 类型层级、注册表）、[timeout-policy](../../sources/deepseek-harness/packages/guard/timeout-policy/src/index.ts) 与 [repeat-tool-reminder](../../sources/deepseek-harness/packages/guard/repeat-tool-reminder/src/index.ts)。

> **先跑起来**
>
> ```bash
> cd examples/D14-dsh-guardrail-demo
> pnpm install
> pnpm start          # 打印 S1–S7 七段 + 跑 8 条断言
> ```
>
> **学完你能** —— 在 pre-execute 缝上写一个自己的安全护栏，并用 decide() 的优先级链解释每次判决。
> **前置** —— D02（工具执行管线）；全程离线，不需要 key。

![D14 · 自写安全护栏：pre-execute 缝上的四种决定](diagrams/guardrail-decisions.svg)

交互版：[guardrail-decisions.html](diagrams/guardrail-decisions.html) · IR 源：[guardrail-decisions.architecture.json](diagrams/guardrail-decisions.architecture.json)

> **口径**：双运行实测，输出除 `runtime = …` 一行外逐行一致（`runtime-out-node.txt` / `runtime-out-bun.txt` 有留档）。护栏日志经 `src/index.ts` 的 stdout 包装器收集，与场景输出同流，所以顺序就是真实发生顺序。

## 0 知识点清单

本篇 十四 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 决定形状与优先级链：`cancel > deny（名单）> deny（命令模式）> ask > allow`，优先级有掩盖效应 | 第 4 节 · `src/index.ts:114` |
| K2 | 非 allow 先留痕再返回：日志是「谁在什么时候被哪条规则拦下」的唯一证据 | 第 4 节 · `src/index.ts:106` |
| K3 | 脱敏落在键名上：规范化后精确或后缀匹配，`maxTokens` 不被 `token` 误伤 | 第 3 节 · `src/index.ts:93` |
| K4 | ask 走审批缝：护栏只返回决定，管线把它映射成 `approval.request()`，四种结局各有错误码 | 第 5 节 · `src/index.ts:139` |
| K5 | 审批必须在 open turn 内：审计对要被 turn 包住，否则重载留下不完整垃圾 | 第 5 节 · `src/index.ts:134` |
| K6 | cancel 是规范取消：走 `ABORTED_BEFORE_DISPATCH`，不呈现任何策略身份 | 第 6 节 · `src/index.ts:169` |
| K7 | guard 是单调兜底：在所有 pre-execute 监听之后求值，只能拒绝不能放行 | 第 7 节 · `src/index.ts:182` |
| K8 | timeout-policy 在 `tools/execute` 上**替换结果**：函数体照常跑过，模型看到的是 `TOOL_TIMEOUT` | 第 8 节 · `src/index.ts:205` |
| K9 | 预算是执行侧元数据：没声明 `timeoutMs` 就没有截止时间，预算也不进模型 schema | 第 8 节 · `src/index.ts:224` |
| K10 | 调用方先取消 ≠ 插件超时：分类码按 `TOOL_TIMEOUT` 作用域，调用方 `abort()` 结算为 `ABORTED` | 第 8 节 · `src/index.ts:231` · `src/tools.ts:48` |
| K11 | 提醒只加不改：`additionalContexts` 落到下一步开头的一条 `user/message`，不改写 `tool/result` | 第 9 节 · `src/index.ts:262` · `src/session-probe.ts:62` |
| K12 | 重复链按 (工具名, 规范化参数) 记账：键序不同仍同链，换工具即重置 | 第 9 节 · `src/index.ts:278` |
| K13 | 证据链完全离线：stdout 包装器 + 探针工具 + 脚本化适配器，不花 key 也能造证据 | 第 3 节 · `src/index.ts:51` · `src/seam.ts:21` · `src/plugins/probe-tools.ts:36` |
| K14 | 装配全在 patch 清单：15 行里 3 行自写文件，代码里没有一处 `ctx.plugin()` | 第 2 节 · `src/index.ts:61` |

## 1 机制：四条缝，三种决定形状

「给工具调用加一道安全门」在 dsh 里有四条缝，能力并不对等——**决定的形状**不同，这是 S6/S7 断言写法的依据：

| 缝 | 形状 | 能做什么 | 本示例怎么用 |
|:---|:-----|:---------|:-------------|
| `tools/pre-execute` | waterfall，`(exec, next)` | 返回 `PreToolDecision`：**allow / deny / ask / cancel** | 自写护栏挂这里（§3–§7） |
| `ctx.tools.guard()` | 单调函数，返回拒绝理由或 undefined | 只能拒绝，不能放行；在 pre-execute 之后求值 | S5 对照 |
| `tools/execute` | waterfall，包装一次 dispatch，`(exec, next)` | 换 `exec.signal`、**替换** `next()` 的结果 | S6：`timeout-policy` |
| `tools/post-execute` | waterfall，`(exec, result, next)` | 返回 `PostToolDecision`：给结果**加** `additionalContexts` 或阻断，不能改写 `result` | S7：`repeat-tool-reminder` |

> 四条缝的区别不是强弱，而是形状（见上表）。关键一句：**超时不是 deny，提醒不是结果替换**——把这三件事混成一种，断言就会写错。

架构位置（三层同心圆：cordis 内核 → dsh 能力包 → 本工程的组合层；护栏在最外层监听中间层 `tools` 的 pre-execute 事件，不改任何内层代码）：

![dsh-lab 三层同心结构](architecture.svg)

决定就一个纯函数，顺序即优先级（`src/plugins/safety-guardrail/index.ts`）：

```ts
/**
 * 决定这次调用怎么处理——策略全部来自 config，顺序即优先级：
 * cancel > deny（名单）> deny（命令模式）> ask > allow。
 * 调用 `next()` 则表示交给下一个监听；直接返回决定则终止传递。
 */
export function decide(exec: Readonly<ToolExecution>, config: Config): PreToolDecision {
  if (config.cancelTools.includes(exec.name)) return { kind: 'cancel' }
  if (config.denyTools.includes(exec.name)) {
    return { kind: 'deny', reason: `tool "${exec.name}" is on the guardrail deny list` }
  }
  const command = String((exec.arguments as Record<string, unknown> | null)?.command ?? '')
  for (const pattern of config.denyCommandPatterns) {
    if (pattern !== '' && command.includes(pattern)) {
      return { kind: 'deny', reason: `command contains forbidden pattern "${pattern}"` }
    }
  }
  if (config.askTools.includes(exec.name)) {
    return { kind: 'ask', reason: `tool "${exec.name}" requires approval` }
  }
  return { kind: 'allow' }
}
```

出处：`examples/D14-dsh-guardrail-demo/src/plugins/safety-guardrail/index.ts:110-130`

pre-execute 上的注册本身只有二十行，但含两条语义：**非 allow 先留痕再返回**，**allow 打印脱敏预览后 `next()`**（同文件）：

```ts
export function apply(ctx: Context, config: Config): void {
  const emit = config.sink === 'stdout' ? process.stdout : process.stderr

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = decide(exec, config)
    if (decision.kind !== 'allow') {
      // 任何非 allow 的决定都留痕：这是"谁在什么时候被哪条规则拦下"的唯一证据。
      const reason = decision.kind === 'deny' ? ` reason=${decision.reason}` : ''
      emit.write(
        `${config.prefix} ${decision.kind} tool=${exec.name} agent=${exec.agent === undefined ? '(standalone)' : String(exec.agent.id)}${reason}\n`,
      )
      return decision
    }

    const args = previewArguments(exec.arguments, config.previewChars, config.redactKeys)
    emit.write(
      `${config.prefix} pre-execute tool=${exec.name} agent=${exec.agent === undefined ? '(standalone)' : String(exec.agent.id)} args=${args}\n`,
    )
    return next()
  })
}
```

出处：`examples/D14-dsh-guardrail-demo/src/plugins/safety-guardrail/index.ts:133-153`

脱敏规则落在**键名**上，不是值上（见 [K3]）：键名规范化后**精确或后缀匹配**——`maxTokens` 不被 `token` 误伤，`my_api_key` 会命中 `api_key`：

```ts
function isSensitiveKey(key: string, needle: string): boolean {
  const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')
  const normalizedKey = normalize(key)
  const normalizedNeedle = normalize(needle)
  if (normalizedNeedle.length === 0) return false
  return normalizedKey === normalizedNeedle || normalizedKey.endsWith(normalizedNeedle)
```

出处：`examples/D14-dsh-guardrail-demo/src/plugins/safety-guardrail/index.ts:90-95`

预览是「脱敏 + 截断 + 绝不抛错」三件事的合成，循环引用退化成 `[unserializable]`：

```ts
export function previewArguments(args: unknown, maxChars: number, keys: readonly string[]): string {
  let text: string
  try {
    text = JSON.stringify(redactValue(args, keys)) ?? '{}'
  } catch {
    text = '[unserializable]'
  }
  if (maxChars <= 0 || text.length <= maxChars) return text
  return text.slice(0, Math.max(0, maxChars - 1)) + '…'
```

出处：`examples/D14-dsh-guardrail-demo/src/plugins/safety-guardrail/index.ts:99-107`

## 2 装配：空根配置 + 15 行 patch

**考点** —— K14

`cordis.yml` 是空树 `[]`，全部装配来自 `cordis.patch.yml`：

| 行 id | 包 / 文件 | 角色 |
|:--|:--|:--|
| timer | cordis-plugin-timer | 定时器底座 |
| system-prompt | dsh-system-prompt | agent 创建的前置 |
| tools | dsh-tools | 工具注册表，pre-execute 事件的来源 |
| tool-registry-native | dsh-tool-registry-native | 原生执行器，缺它 execute 报 `TOOL_EXECUTOR_UNAVAILABLE` |
| session | dsh-session | 会话服务 |
| session-projection | dsh-session-projection | 投影注册表（approvalState 挂在这里） |
| agent | dsh-agent | `agents.create` / `resume` |
| llm | dsh-llm | `ToolCallId` 等协议类型与路由注册表 |
| agent-loop | dsh-agent-loop | `agents: []`；S1–S6 不经过它，S7 的 turn/step 由它开 |
| user-approval | dsh-user-approval | 审批缝，`policy: ask` |
| safety-guardrail | `./src/plugins/safety-guardrail/index.ts` | 自写护栏，策略全在 config |
| probe-tools | `./src/plugins/probe-tools.ts` | 九个探针工具（5 个策略 + echo/alt 复读 + 2 个预算） |
| timeout-policy | dsh-tool-call-timeout-policy | S6：包 `tools/execute`，按工具声明的 `timeoutMs` 布截止时间 |
| repeat-tool-reminder | dsh-repeat-tool-reminder | S7：只观察 `tools/post-execute`，阈值 `[3, 5]` |
| scripted-adapter | `./src/plugins/scripted-adapter.ts` | 脚本化 `LlmAdapter`，provider `guardrail-lab`，离线驱动 S7 |

护栏这一行：

```yaml
    - id: safety-guardrail
      name: './src/plugins/safety-guardrail/index.ts'
      config:
        sink: stdout
        previewChars: 240
        denyTools: [demo_danger]
        denyCommandPatterns: ['rm -rf']
        askTools: [demo_ask]
        cancelTools: [demo_cancel]
```

出处：`examples/D14-dsh-guardrail-demo/cordis.patch.yml:53-61`

两个策略各自的行：

```yaml
    - id: timeout-policy
      name: '@deepseek-ai/dsh-tool-call-timeout-policy'
```

出处：`examples/D14-dsh-guardrail-demo/cordis.patch.yml:70-71`

```yaml
    - id: repeat-tool-reminder
      name: '@deepseek-ai/dsh-repeat-tool-reminder'
      config:
        thresholds: [3, 5]
        argumentsPreviewChars: 240
```

出处：`examples/D14-dsh-guardrail-demo/cordis.patch.yml:75-79`

护栏的配置面（schemastery 校验，未给出取默认值）：`previewChars`（默认 240）、`redactKeys`（默认 apiKey / api_key / authorization / cookie / credential / password / secret / token）、`sink`（`stderr`）、`prefix`（`[safety-guardrail]`）、`denyTools` / `denyCommandPatterns` / `askTools` / `cancelTools`（默认 `[]`）。本示例把 `sink` 改成 `stdout`，让护栏日志与场景输出同流（生产默认留在 `stderr`，不打断 REPL 的流式渲染）。

`repeat-tool-reminder` 只用到两项：`thresholds`（默认 `[3, 5, 8]`，本示例改成 `[3, 5]` 让一个 turn 走完两级；升序规范化，空数组 / 小于 2 / 重复在加载期直接抛错）与 `argumentsPreviewChars`（默认 500，本示例 240）。

## 3 S1 观察与脱敏：日志先于工具函数体

**考点** —— K3、K13

**装配**——第 2 节那行护栏（`sink: stdout`，`previewChars: 240`）+ `probe-tools`。

**驱动**——一次带密钥与预算字段的 allow 调用：

```ts
console.log('\n=== S1 观察与脱敏 ===')
{
  const result = await executeTool(ctx, 'demo_echo', {
    text: 'hello guardrail',
    apiKey: 'sk-live-123',
    authorization: 'Bearer abc',
    maxTokens: 4096,
  })
  console.log(`echo 结果：${blocksToText(result.content)}`)
  assert(result.isError !== true, 'allow 的调用应当执行')

  const line = guardrailLines.find(l => l.includes('tool=demo_echo')) ?? ''
  console.log(`日志先于函数体：${bodySawGuardrail['demo_echo'] === true}`)
  assert(bodySawGuardrail['demo_echo'] === true, '护栏日志必须先于工具函数体')
  const redacted = line.includes('[REDACTED]')
  const noLeak = !line.includes('sk-live-123') && !line.includes('Bearer abc')
  const budgetIntact = line.includes('"maxTokens":4096')
  console.log(`脱敏：[REDACTED] 在场=${redacted}，明文密钥缺席=${noLeak}，maxTokens 未误伤=${budgetIntact}`)
  assert(redacted && noLeak && budgetIntact, '脱敏预览不符')
```

出处：`examples/D14-dsh-guardrail-demo/src/index.ts:79-99`（锚点 [K3] 在 :93）

**实测**：

```text
=== S1 观察与脱敏 ===
[safety-guardrail] pre-execute tool=demo_echo agent=(standalone) args={"text":"hello guardrail","apiKey":"[REDACTED]","authorization":"[REDACTED]","maxTokens":4096}
echo 结果：echo: hello guardrail
日志先于函数体：true
脱敏：[REDACTED] 在场=true，明文密钥缺席=true，maxTokens 未误伤=true
```

**机制**——「日志先于函数体」不是断言技巧，而是探针在函数体第一行查现场：`guardrailLines` 由 stdout 包装器填充，`markBody()` 在函数体开始时检查这一行是否已在场：

```ts
export const guardrailLines: string[] = []
/** 真正执行过的工具函数体（按顺序）。 */
export const bodyOrder: string[] = []
/** 每个工具函数体开始时，护栏日志是否已在场。 */
export const bodySawGuardrail: Record<string, boolean> = {}

/** 两个预算探针共用的函数体时长；唯一的变量是声明的 `timeoutMs`。 */
export const BUDGET_BODY_MS = 60

/** 预算探针的执行证据：函数体实际跑了多久、有没有被 `exec.signal` 提前打断。 */
export const budgetEvidence: Record<string, { bodyMs: number; sawAbort: boolean }> = {}
```

出处：`examples/D14-dsh-guardrail-demo/src/seam.ts:16-30`（锚点 [K13] 在 :21）

```ts
function markBody(tool: string): void {
  bodySawGuardrail[tool] = guardrailLines.some(line => line.includes(`tool=${tool}`))
  bodyOrder.push(tool)
}
```

出处：`examples/D14-dsh-guardrail-demo/src/plugins/probe-tools.ts:35-40`（锚点 [K13] 在 :36）

包装器必须**透传**原始 write（否则场景输出全消失），`bind(process.stdout)` 保住 `this`：

```ts
const originalWrite = process.stdout.write.bind(process.stdout)
process.stdout.write = ((chunk: Uint8Array | string, ...rest: unknown[]) => {
  const text = String(chunk)
  if (text.includes('[safety-guardrail]')) guardrailLines.push(text.trimEnd())
  return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
}) as typeof process.stdout.write
```

出处：`examples/D14-dsh-guardrail-demo/src/index.ts:54-59`（锚点 [K13] 在 :51）

## 4 S2 deny：先留痕再拦截

**考点** —— K1、K2

**装配**——同一棵树，不改装配；这一场只改护栏的策略配置（名单与命令模式）。

**驱动**——名单拒绝与命令模式拒绝各一次；模式规则用不在名单上的 `demo_shell`，因为优先级会让名单工具永远先被名单拦下：

```ts
console.log('\n=== S2 deny：名单与命令模式 ===')
{
  const byList = await executeTool(ctx, 'demo_danger', {})
  const listLine = guardrailLines.find(l => l.includes('deny tool=demo_danger')) ?? ''
  console.log(`名单 deny：isError=${byList.isError === true}，留痕=${listLine.includes('reason=')}`)
  assert(byList.isError === true && listLine.includes('deny list'), '名单拒绝应当留痕并拦截')

  // 模式 deny 用不在名单上的 demo_shell：优先级 cancel > 名单 > 模式，
  // 名单工具永远先被名单拦下，模式规则要用干净工具才能单独看见。
  const byPattern = await executeTool(ctx, 'demo_shell', { command: 'rm -rf /tmp/x' })
  console.log(`模式 deny：isError=${byPattern.isError === true}，reason=${blocksToText(byPattern.content)}`)
  assert(byPattern.isError === true && blocksToText(byPattern.content).includes('forbidden pattern'), '命令模式应当拒绝')
  console.log(`函数体从未执行：${!bodyOrder.includes('demo_danger') && !bodyOrder.includes('demo_shell')}`)
  assert(!bodyOrder.includes('demo_danger') && !bodyOrder.includes('demo_shell'), '被拒绝的工具函数体不应执行')
```

出处：`examples/D14-dsh-guardrail-demo/src/index.ts:103-120`（锚点 [K2] 在 :106 · [K1] 在 :114）

**实测**：

```text
=== S2 deny：名单与命令模式 ===
[safety-guardrail] deny tool=demo_danger agent=(standalone) reason=tool "demo_danger" is on the guardrail deny list
   …（略）
模式 deny：isError=true，reason=Error: command contains forbidden pattern "rm -rf"
函数体从未执行：true
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 9–14 行）

**机制**——被拒绝的工具函数体**绝不执行**（`bodyOrder` 里没有它），模型看到的是 `Error: <reason>`，turn 照常收尾；优先级的掩盖效应见上面驱动注释（名单工具永远先被名单拦下）。

## 5 S3 ask：管线自动走 approval 缝

**考点** —— K4、K5

**装配**——`user-approval` 行 `policy: ask`；护栏只返回决定、不自己调审批，由管线映射成 `approval.request()`（见 [K4]）。

**驱动**——同一工具的四条路：

```ts
  // approval.request() 必须在 open turn 内：审计对（approval/asked + decided）
  // 要被 turn 包住，否则重载时是崩溃尾巴垃圾。真实部署里 turn 由 agent-loop
  // 打开；这里直接驱动管线，所以手动 append turn/start 把门打开。
  agent.session.append('turn/start', { turn: 1 })

  // 回答器批准：ask → allowed-once → 照常执行。
  const offAllow = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'allowed-once')
  const allowed = await executeTool(ctx, 'demo_ask', {}, agent)
  offAllow()
  console.log(`回答器批准：isError=${allowed.isError === true}（allowed-once → 执行）`)
  assert(allowed.isError !== true && bodyOrder.includes('demo_ask'), '批准后应当执行')

  // 回答器拒绝：deny 带 ApprovalError/APPROVAL_REJECTED。
  const offReject = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'rejected')
  const rejected = await executeTool(ctx, 'demo_ask', {}, agent)
  offReject()
  console.log(`回答器拒绝：code=${errorCode(rejected)}`)
  assert(errorCode(rejected) === 'APPROVAL_REJECTED', '拒绝应当带 APPROVAL_REJECTED')

  // 无回答器：fail-closed（unavailable），不是默许。
  const unanswered = await executeTool(ctx, 'demo_ask', {}, agent)
  console.log(`无回答器：code=${errorCode(unanswered)}`)
  assert(errorCode(unanswered) === 'APPROVAL_UNAVAILABLE', '无回答器应当 fail-closed')

  // 无 agent：审批请求没有路由对象，同样降级 unavailable。
  const standalone = await executeTool(ctx, 'demo_ask', {})
  console.log(`无 agent：code=${errorCode(standalone)}`)
  assert(errorCode(standalone) === 'APPROVAL_UNAVAILABLE', '无 agent 应当降级 unavailable')
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
```

出处：`examples/D14-dsh-guardrail-demo/src/index.ts:131-163`（锚点 [K5] 在 :134 · [K4] 在 :139）

**实测**：

```text
=== S3 ask：审批缝 ===
[safety-guardrail] ask tool=demo_ask agent=guardrail-demo-ask
   …（略）
[safety-guardrail] ask tool=demo_ask agent=(standalone)
无 agent：code=APPROVAL_UNAVAILABLE
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 16–24 行）

**机制**——四种结局一一映射（回答器 `allowed-once` → 照常执行；`rejected` → deny 带 `APPROVAL_REJECTED`；无回答器 / 无 agent → fail-closed 的 `APPROVAL_UNAVAILABLE`），「审批必须在 open turn 内」的原因见驱动注释首段。护栏日志带 `agent=<id>`：示例用固定 SessionId（`guardrail-demo-ask`）而不是时间戳后缀，输出才可复现对比。

## 6 S4 cancel：规范取消，不呈现策略拒绝

**考点** —— K6

**装配**——同一棵树、同一批工具；这一场走的是**规范取消**（上游 `user-approval` 组的取消路径），不经过自写护栏的决定面。

**驱动**：

```ts
console.log('\n=== S4 cancel：规范取消 ===')
{
  const cancelled = await executeTool(ctx, 'demo_cancel', {})
  console.log(`cancel 结果：${blocksToText(cancelled.content)}`)
  assert(cancelled.isError === true && errorCode(cancelled) === 'ABORTED_BEFORE_DISPATCH', 'cancel 应当走规范取消结果')
  console.log(`函数体未执行：${!bodyOrder.includes('demo_cancel')}`)
  assert(!bodyOrder.includes('demo_cancel'), '被取消的工具函数体不应执行')
```

出处：`examples/D14-dsh-guardrail-demo/src/index.ts:167-175`（锚点 [K6] 在 :169）

**实测**：

```text
=== S4 cancel：规范取消 ===
[safety-guardrail] cancel tool=demo_cancel agent=(standalone)
cancel 结果：Error: tool call aborted before dispatch
函数体未执行：true
```

**机制**——cancel 与 deny 的差别在模型视角：deny 给一条拒绝理由（模型能据此改道），cancel 走规范取消结果 `Error: tool call aborted before dispatch`（`error.info = { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' }`），不呈现任何策略身份；函数体同样不执行。注意常量名与值不同：`TOOL_ABORTED_BEFORE_DISPATCH` 的值是 `'ABORTED_BEFORE_DISPATCH'`，断言要写值。

## 7 S5 guard 对照：单调拒绝

**考点** —— K7

**装配**——同一棵树；这一场多挂一条 `ctx.tools.guard()`（官方 guard 组），与自写护栏并排对照——两者的决定形状不同。

**驱动**——护栏对 `demo_guarded` 是 allow（日志照打），官方 guard 在其后仍然拒绝；摘除 guard 即恢复放行：

```ts
  // 护栏对 demo_guarded 是 allow（日志照打），但官方 guard 在其后仍然拒绝。
  const release = ctx.tools.guard(exec => (exec.name === 'demo_guarded' ? 'monotonic guard denial' : undefined))
  const guarded = await executeTool(ctx, 'demo_guarded', {})
  const allowLine = guardrailLines.filter(l => l.includes('pre-execute tool=demo_guarded')).length
  console.log(`guard 在场：isError=${guarded.isError === true}（pre-execute 仍 allow，日志 × ${allowLine}）`)
  assert(guarded.isError === true && blocksToText(guarded.content).includes('monotonic guard denial'), 'guard 应当单调拒绝')

  // 摘掉 guard 后同一调用放行——guard 没有 allow 结果，摘除即恢复。
  release()
  const freed = await executeTool(ctx, 'demo_guarded', {})
  console.log(`guard 摘除：isError=${freed.isError === true}`)
  assert(freed.isError !== true, '摘除 guard 后应当放行')
```

出处：`examples/D14-dsh-guardrail-demo/src/index.ts:181-194`（锚点 [K7] 在 :182）

**实测**：

```text
=== S5 guard 对照：单调拒绝 ===
[safety-guardrail] pre-execute tool=demo_guarded agent=(standalone) args={}
guard 在场：isError=true（pre-execute 仍 allow，日志 × 1）
[safety-guardrail] pre-execute tool=demo_guarded agent=(standalone) args={}
guard 摘除：isError=false
```

**机制**——`ctx.tools.guard()` 在每个 pre-execute 监听**之后**才求值，且没有 allow 结果，所以监听顺序不能把拒绝翻回放行——这就是「单调」；`release()` 摘除后同一调用立即恢复。

## 8 S6 预算超时：同一段函数体，只差预算

**考点** —— K8、K9、K10

**装配**——`timeout-policy` 一行；两个预算探针的函数体都是 `BUDGET_BODY_MS = 60`（协作式：`exec.signal` 一 abort 就 settle），唯一变量是声明的预算。

**驱动**：

```ts
  const overBudgetMs = ctx.tools.get('demo_budget_over')?.timeoutMs
  const underBudgetMs = ctx.tools.get('demo_budget_under')?.timeoutMs

  const over = await executeTool(ctx, 'demo_budget_over', {})
  const overEvidence = budgetEvidence['demo_budget_over']
  console.log(`超预算：budget=${overBudgetMs}ms，body 目标=${BUDGET_BODY_MS}ms → isError=${over.isError === true}，code=${errorCode(over)}`)
  console.log(`模型看到：${blocksToText(over.content)}`)
  console.log(`函数体照常跑过=${bodyOrder.includes('demo_budget_over')}，协作取消=${overEvidence?.sawAbort === true}`)
  assert(over.isError === true && errorCode(over) === 'TOOL_TIMEOUT', '超预算应当以 TOOL_TIMEOUT 结算')
  assert(blocksToText(over.content) === `Error: tool call timed out after ${String(overBudgetMs)}ms`, 'TOOL_TIMEOUT 文案应带预算毫秒数')
  assert(bodyOrder.includes('demo_budget_over') && overEvidence?.sawAbort === true, '协作工具应当先看到 abort，再被替换成 TOOL_TIMEOUT')

  const under = await executeTool(ctx, 'demo_budget_under', {})
  const underEvidence = budgetEvidence['demo_budget_under']
  console.log(`未超预算：budget=${underBudgetMs}ms，body 目标=${BUDGET_BODY_MS}ms → isError=${under.isError === true}，code=${errorCode(under) ?? '(无)'}`)
  assert(under.isError !== true && underEvidence?.sawAbort === false, '预算够用时原样通过，函数体不应被打断')
  assert(blocksToText(under.content) === 'demo_budget_under body ran', '未超时的结果保持工具自己的渲染')
  console.log(`边界：同一段 ${BUDGET_BODY_MS}ms 函数体，${overBudgetMs}ms 预算超时、${underBudgetMs}ms 预算通过`)

  // timeout-policy 只包「声明了 timeoutMs」的工具：没声明的没有默认预算。
  const echoBudget = ctx.tools.get('demo_echo')?.timeoutMs
  console.log(`未声明预算：demo_echo.timeoutMs=${String(echoBudget)}（不设截止时间）`)
  assert(echoBudget === undefined, 'demo_echo 不应声明 timeoutMs')

  // 调用方先取消 ≠ 插件自己的截止时间：分类码按 TOOL_TIMEOUT 作用域。
  const controller = new AbortController()
  const pending = executeTool(ctx, 'demo_budget_under', {}, undefined, controller.signal)
  setTimeout(() => controller.abort('caller cancelled'), 10)
  const aborted = await pending
  console.log(`调用方先取消：code=${errorCode(aborted)}（不是 TOOL_TIMEOUT——插件只认自己的计时器）`)
  assert(errorCode(aborted) === 'ABORTED', '调用方先取消应当是 ABORTED，而不是 TOOL_TIMEOUT')
```

出处：`examples/D14-dsh-guardrail-demo/src/index.ts:201-238`（锚点 [K8] 在 :205 · [K9] 在 :224 · [K10] 在 :231）

**实测**：

```text
=== S6 timeout-policy：预算超时 ===
[safety-guardrail] pre-execute tool=demo_budget_over agent=(standalone) args={}
   …（略）
[safety-guardrail] pre-execute tool=demo_budget_under agent=(standalone) args={}
调用方先取消：code=ABORTED（不是 TOOL_TIMEOUT——插件只认自己的计时器）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 37–47 行）

**机制**——缝在 `tools/execute` 上，做的事只有三步：读工具声明的预算、把派生截止时间换到 `exec.signal` 上、超时则**替换**结果（源码快照 `timeout-policy/src/index.ts:56-80`）：

```ts
  ctx.on('tools/execute', async (exec, next): Promise<ToolExecutionResult> => {
    const timeoutMs = exec.definition?.timeoutMs
    // A tool that declares no budget: no deadline, delegate unchanged.
    if (timeoutMs === undefined) return next()

    using d = deadline(exec.signal, timeoutMs, TOOL_TIMEOUT)
    // Swap the derived deadline onto exec for dispatch, then restore the
    // caller's own signal so post-execute listeners never see this plugin's
    // (possibly already-aborted) timeout signal.
    const upstream = exec.signal
    exec.signal = d.signal
    try {
      const result = await next()
      // If OUR timer fired (scoped by code — a nested outer deadline reads as
      // undefined here), the tool/capability saw the abort and reached
      // quiescence; replace whatever it returned (its own abort result) with the
      // structured TOOL_TIMEOUT the model sees.
      if (timeoutOf(d.signal, TOOL_TIMEOUT) !== undefined) {
        return toolTimeoutResult(timeoutMs)
      }
      return result
    } finally {
      exec.signal = upstream
    }
  })
```

出处：`sources/deepseek-harness/packages/guard/timeout-policy/src/index.ts:56-80`

边界就锁在这一对探针上（函数体时长是常量，「超时」的原因只能是预算本身）。三条反向事实：

- `demo_echo` 没有 `timeoutMs`：`ctx.tools.get()` 读不到预算，插件原样 `next()`——**没有注册域默认预算**，所以 `bash` / `read` / `write` / `edit` 这类工具永远不被这条策略切；
- 调用方 10ms 就 `abort()` 的调用结算为 `ABORTED` 而不是 `TOOL_TIMEOUT`：`deadline()` 的分类码按插件自己的计时器作用域；
- 预算是**执行侧元数据**，不进模型上下文：`projectToolSchema()` 只白名单 `name / description / parameters`，所以 `demo_budget_over` 的模型可见 schema 里没有 `timeoutMs`（测试用 `Object.hasOwn` 反向断言）。

## 9 S7 重复提醒：第 3 次开始，换工具即重置

**考点** —— K11、K12

**装配**——`repeat-tool-reminder`（`thresholds: [3, 5]`）+ `scripted-adapter`（provider `guardrail-lab`）。

**驱动**——这一条没法用「直接 `callTool`」演：守卫按 `exec.agent` 记账（无 agent 的调用直接忽略），且提醒不是工具结果而是下一步开头的消息（[K11]）。所以挂脚本化适配器真跑一个 turn，剧本就两段：

```ts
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
```

出处：`examples/D14-dsh-guardrail-demo/src/plugins/scripted-adapter.ts:46-56`

```ts
  const repeat = await runScriptedTurn(ctx, REPEAT_MODEL, 'guardrail-demo-repeat')
  console.log(`repeat 路由：demo_echo 连打 5 次（第 2 次参数键序相反），提醒 × ${repeat.reminders.length}`)
  assert(repeat.turnEndReason === 'completed', 'repeat turn 应当正常收尾')
  assert(repeat.reminders.length === 2, '阈值 [3, 5] 只应在第 3、5 次提醒')

  const [gentle, detailed] = repeat.reminders
  assert(gentle !== undefined && detailed !== undefined, '两次提醒都应被注入')
  console.log(`第 3 次：summary=${String(gentle.summary)}，gentle 文案=${gentle.text.includes('repeating the exact same tool call')}`)
  assert(gentle.summary === 'demo_echo × 3', '第一次提醒的 summary 应是第 3 次')
  assert(!gentle.text.includes('consecutive_calls'), '第 3 次是 gentle 版，不列次数与参数')
  assert(detailed.summary === 'demo_echo × 5', '第二次提醒的 summary 应是第 5 次')
  console.log(`第 5 次：summary=${String(detailed.summary)}，点名工具与次数=${detailed.text.includes('- tool: demo_echo') && detailed.text.includes('consecutive_calls: 5')}`)
  assert(detailed.text.includes('consecutive_calls: 5'), '第 5 次是 detailed 版，应列出连击次数')
  assert(detailed.text.includes(`- arguments: ${REPEAT_CANONICAL_ARGUMENTS}`), 'detailed 版引用的是 key-sort 后的规范参数')
  console.log(`键序不同仍同链：引入参数=${REPEAT_CANONICAL_ARGUMENTS}`)

  // 注入位置：在第 N 个 tool/result 之后、下一条 assistant/message 之前——
  // 循环把 additionalContexts 缓冲到 next-step，下一步开头作为 user/message 落盘。
  const before = repeat.types.slice(0, gentle.index).filter(type => type === 'tool/result').length
  const after = repeat.types.slice(gentle.index + 1)
  const nextAssistant = after.indexOf('assistant/message')
  const between = after.slice(0, nextAssistant < 0 ? undefined : nextAssistant).filter(type => type === 'tool/result').length
  console.log(`注入位置：第 ${before} 个 tool/result 之后、下一条 assistant/message 之前（中间无 tool/result=${between === 0}）`)
  assert(before === 3 && nextAssistant >= 0 && between === 0, '提醒应落在第 3 个工具结果之后、下一次模型回答之前')
  const detailedBefore = repeat.types.slice(0, detailed.index).filter(type => type === 'tool/result').length
  assert(detailedBefore === 5, '第二条提醒应落在第 5 个工具结果之后')

  // 提醒是附加消息，不是结果替换：tool/result 仍是工具自己的输出。
  console.log(`工具结果未被改写：${String(repeat.toolResults[0])}（× ${repeat.toolResults.length}）`)
  assert(repeat.toolResults.length === 5 && repeat.toolResults.every(text => text === 'echo: same call'), '提醒不应改写 tool/result')

  const switched = await runScriptedTurn(ctx, SWITCH_MODEL, 'guardrail-demo-switch')
  console.log(`switch 路由：echo → echo → demo_alt → echo → echo，工具结果=${switched.toolResults.join(' / ')}`)
  console.log(`换工具后提醒 × ${switched.reminders.length}`)
  assert(switched.turnEndReason === 'completed', 'switch turn 应当正常收尾')
  assert(switched.toolResults.length === 5 && switched.toolResults[2] === 'alt: other call', 'switch 路由应当真的换了工具')
  assert(switched.reminders.length === 0, '换工具后链重置，不应提醒')
```

出处：`examples/D14-dsh-guardrail-demo/src/index.ts:244-284`（锚点 [K11] 在 :262 · [K12] 在 :278）

**实测**：

```text
=== S7 repeat-tool-reminder：重复调用提醒 ===
[safety-guardrail] pre-execute tool=demo_echo agent=guardrail-demo-repeat args={"text":"same call","maxTokens":4096}
   …（略）
switch 路由：echo → echo → demo_alt → echo → echo，工具结果=echo: same call / echo: same call / alt: other call / echo: same call / echo: same call
换工具后提醒 × 0
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 49–67 行）

**机制**——守卫在 post-execute 上「观察、加料、从不止损」：先计数（状态推进与下游结果无关），再 `next()` 让后面的监听仍可阻断，最后把提醒折进 `additionalContexts`——两种决策变体都带这个字段，所以被拦下的调用也会拿到提醒（源码快照 `repeat-tool-reminder/src/index.ts:205-225`）：

```ts
  function observe(exec: ToolExecution, result: Readonly<ToolExecutionResult>): UserMessage | undefined {
    if (!exec.agent || exec.parent !== undefined) return undefined
    if (!result.isError && restartPatterns.some(pattern => pattern.test(exec.name))) {
      chains.delete(exec.agent)
      return undefined
    }
    if (!tracked(exec.name)) return undefined
    const canonical = canonicalize(exec.arguments)
    const key = JSON.stringify([exec.name, canonical])
    const chain = chains.get(exec.agent)
    const count = chain !== undefined && chain.key === key ? chain.count + 1 : 1
    chains.set(exec.agent, { key, count })
    if (!thresholdSet.has(count)) return undefined
    const text = count === thresholds[0]
      ? GENTLE_REMINDER
      : detailedReminder(exec.name, count, previewArguments(canonical, argumentsPreviewChars))
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} × ${count}` },
    })
```

出处：`sources/deepseek-harness/packages/guard/repeat-tool-reminder/src/index.ts:205-224`

落点是**第 N 个 `tool/result` 之后、下一条 `assistant/message` 之前**的一条 `user/message`（缓冲机制见驱动注释）：既不改写 `tool/result`，也不新增 session 事件类型。观察侧只订阅 `session/event`（同步读会话历史的接口已废弃）。

## 10 运行

```bash
cd examples/D14-dsh-guardrail-demo
pnpm install             # 20 依赖，全部精确 pin
pnpm run typecheck       # tsc --noEmit：类型契约校验
pnpm start               # 七场景，末行 GUARDRAIL_DEMO_OK
pnpm run start:bun       # Bun：直接跑通，无需任何补丁，除 runtime 行外逐行一致
pnpm test                # 8 pass / 0 fail（3 个文件）
pnpm run test:bun
```

实测输出 = 第 2～8 节七段实测按 S1→S7 顺序拼接，末行 `GUARDRAIL_DEMO_OK`；`$ …` 命令回显与 `cordis.patch.yml` 全文略去（装配见第 2 节的表与片段）。

几个值得注意的事实：**15** 行装配里有 **3** 行自写文件（护栏、探针工具、脚本化适配器）；**9** 个探针工具产出证据链（`bodyOrder` / `bodySawGuardrail` / `budgetEvidence`）。各场景的实测结论见第 3～9 节；双运行时除 runtime 行外逐行一致，**Bun 直接跑通，无需任何补丁**。

（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

## 11 文件与验证

```text
D14-dsh-guardrail-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 20 依赖精确 pin；NodeNext + allowImportingTsExtensions
├── cordis.yml                # 空树 []
├── cordis.patch.yml          # 装配清单（第 2 节的表）
├── architecture.svg          # 三层同心圆（§1）
├── runtime-out-node.txt      # Node 实测留档
├── runtime-out-bun.txt       # Bun 实测留档
└── src/
    ├── index.ts              # 七场景 S1–S7 + stdout 包装器
    ├── tools.ts              # executeTool / callTool 批接口封装（可选传 signal）
    ├── session-probe.ts      # session/event 探针 + 脚本化 turn 驱动（S7 与测试共用）
    ├── timeout-policy.test.ts          # 预算超时 ×2
    ├── repeat-tool-reminder.test.ts    # 重复提醒 ×2
    └── plugins/
        ├── safety-guardrail/index.ts   # 护栏本体（Config / redact / preview / decide / apply）
        ├── safety-guardrail/index.test.ts  # 纯函数 ×4
        ├── probe-tools.ts    # 顺序 / 预算证据
        └── scripted-adapter.ts # 脚本化 LlmAdapter
```

测试分三个文件、8 个用例，全部对着**真实装配树**（同一份 `cordis.patch.yml`，每个用例 boot 一次、`finally` 里 dispose）：

| 文件 | 用例 | 断言什么 |
|:--|:--|:--|
| [src/plugins/safety-guardrail/index.test.ts](src/plugins/safety-guardrail/index.test.ts) | 4 | 脱敏替换、预览截断、循环引用不抛错、decide 优先级（纯函数） |
| [src/timeout-policy.test.ts](src/timeout-policy.test.ts) | 2 | 25ms 预算 → 超时结算（含 `error.info`、文案、函数体见过 abort），250ms 预算 → 原样通过 |
| [src/repeat-tool-reminder.test.ts](src/repeat-tool-reminder.test.ts) | 2 | 第 3 次 gentle / 第 5 次 detailed（含 `summary`、`consecutive_calls`、规范参数）；`tool/result` 未被改写；换工具后 0 提醒 |

顺序断言（「日志先于函数体」「被拦的函数体从未执行」）留在 `src/index.ts` 的 S1–S5：它们要的是同一棵树上连续发生的事件，写进 `start` 的输出比写进测试更直观；两个策略的阈值/次数断言则在上面两个测试文件里（与 S6/S7 用同一套探针与脚本）。

按顺序验证：`pnpm install` → `pnpm run typecheck`（0 错误）→ `pnpm start` / `pnpm run start:bun`（末行 `GUARDRAIL_DEMO_OK`，除 runtime 行外逐行一致）→ `pnpm test` / `pnpm run test:bun`（各 8 pass / 0 fail）。本示例不依赖环境变量、端口或外部服务。

## 12 延伸阅读

四条策略缝的源码：[guard 包](../../sources/deepseek-harness/packages/guard/repeat-tool-reminder/src/index.ts)（timeout-policy、repeat-tool-reminder）与 [tools 包](../../sources/deepseek-harness/packages/core/tools/src/index.ts)（`guard()` 的单调契约）；工具注册与执行面见 [D02 篇](../D02-dsh-tool-pipeline-demo/README.md)；权限预设见 [D09 篇](../D09-dsh-sandbox-demo/README.md)。

## 13 本篇不覆盖

- **`repeat-tool-reminder` 的 `include` / `exclude` 通配作用域**：本示例只演默认「全跟踪 + 换工具重置」。`*` 通配、untracked 调用「既不计数也不重置」的透明语义、以及 `argumentsPreviewChars` 截断后的 `… (+N more chars)` 尾巴，见包内 README 与 [repeat-tool-reminder/src/index.ts](../../sources/deepseek-harness/packages/guard/repeat-tool-reminder/src/index.ts) 的 `tracked()` / `previewArguments()`。
- **用户插话重置链**：`agent/pre-step` 里 `messages.some(m => m.source.kind === 'user')` 会删掉该 agent 的链；本示例的 turn 只有一条开场用户消息，没有演「提醒后再插一句话让计数归零」。
- **多 agent 隔离**：链是 `WeakMap<Agent, Chain>`，S7 的两个路由各用一个 agent；本示例没有让两个 agent 交替调用同一工具来证明互不串账。
- **不协作的工具**：`timeout-policy` 只能「请求取消」，不能硬停。本示例两个预算探针都在 `exec.signal` 上 settle；「工具完全忽略 signal → 截止时间到了也没有超时结果、调用方一直等」这条负面路径没有演（源码 `await next()` 之外没有逃生口）。
- **`guard` 组的其余策略**：`llm-retry`、`compaction-basic` / `compaction-image-offload`、`session-checkpoint-policy`、`session-projection-cache` 等只讲装配不演行为；重试与压缩的可对照数字在 [可靠性示例](../D20-dsh-reliability-demo/README.md)，那里也有一条 timeout 场景。
- **审批与管线的完整词汇表**：[dsh-hitl-demo](../D08-dsh-hitl-demo/README.md) 讲 approval 的全部结局与真实 turn 内的工具审批；[dsh-tool-pipeline-demo](../D02-dsh-tool-pipeline-demo/README.md) 讲五段管线本身；[dsh-llm-adapter-demo](../D04-dsh-llm-adapter-demo/README.md) 讲一个真正解析并映射 provider 协议的适配器——本示例的 `scripted-adapter` 只是「离线剧本」，不是 provider 实现。
- **图表**：`diagrams/guardrail-decisions.*` 只画 pre-execute 的四种决定；`tools/execute` 与 `tools/post-execute` 两条缝没有配图（新增图要同时提交 IR/HTML/SVG 并过 `pnpm diagram:arrows:check`，本篇不扩图）。

## 14 小结

这个示例验证了 4 件事：

- 护栏是装配清单里的**一行本地插件**：观察与策略都挂在 `tools/pre-execute` waterfall 上，策略全部来自 config，改规则不改代码，摘插件不改管线。
- 四种决定各有处理方式：allow 留脱敏预览、deny 留拒绝理由、ask 交审批缝（必须在 open turn 内）、cancel 走规范取消；官方 guard 是它们之后的单调兜底。
- `guard` 组的另外两个策略形状完全不同：`timeout-policy` 在 `tools/execute` 上**替换结果**（工具自己声明预算、没有默认值、调用方先取消仍是 `ABORTED`）；`repeat-tool-reminder` 在 `tools/post-execute` 上**只加消息**（第 3/5 次、换工具即重置、落在下一步开头）。
- 证据链可以完全离线构造：探针工具 + stdout 包装器证明「日志先于函数体」「被拦的函数体从未执行」「函数体跑过但结果被替换」；脚本化 `LlmAdapter` 再让重复提醒这种「必须有模型步」的策略也能不花 key 地跑起来。

兄弟示例：[dsh-tool-pipeline-demo](../D02-dsh-tool-pipeline-demo/README.md)（管线五段机制本身）、[dsh-hitl-demo](../D08-dsh-hitl-demo/README.md)（审批缝的完整词汇表与真实 turn 内的工具审批）、[dsh-reliability-demo](../D20-dsh-reliability-demo/README.md)（重试 / 超时 / 压缩三条可靠性策略的对照场景）、[dsh-chat-demo](../D15-dsh-chat-demo/README.md)（护栏副本在完整终端里的样子）。
上一篇：[D13 · dsh 的存储示例](../D13-dsh-storage-demo/README.md) ｜ 下一篇：[D15 · dsh 的 chat 示例](../D15-dsh-chat-demo/README.md)
