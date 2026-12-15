# D03 · dsh 的上下文装配示例

上下文窗口有限，「模型看到什么」是一门经济学。本示例把它拆成两层——装配层（有序 section + 变量 + 工具 schema）与节流层（token 计量、超长结果裁剪、大输出溢写）——并把六个观察点全部真实触发。全部离线、不需要 key；big-text 工具在 `cordis.patch.yml` 里声明，代码里没有一处 `ctx.plugin()`。

> **先跑起来**
>
> ```bash
> cd examples/D03-dsh-context-demo
> pnpm install
> pnpm start          # 打印六段：section 装配、token 计量、裁剪与溢写
> ```
>
> **学完你能** —— 用 section() / variable() / assemble() 装配系统提示词，并为一条工具结果选裁剪还是溢写。
> **前置** —— D01、D02（装配与工具管线）；全程离线，不需要 key。

![D03 · 上下文装配：section 贡献 → 插值渲染 → 裁剪与溢写节流](diagrams/context-assembly.svg)

交互版：[context-assembly.html](diagrams/context-assembly.html) · IR 源：[context-assembly.architecture.json](diagrams/context-assembly.architecture.json)

> **版本与引用口径**：`@deepseek-ai/*` 0.3.0-rc.2、`@deepseek-ai/cordis` 4.2.0；源码引用指向 `sources/deepseek-harness` 的同版快照。

## 0 知识点清单

本篇 十二 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | section 装配是可逆 effect：`section()` 返回精确解除函数，摘掉即从产物里消失 | 第 3 节 · `src/index.ts:52` |
| K2 | 变量插值在装配期求值：未注册变量直接抛错（fail-loud），不把 `{{x}}` 送给模型 | 第 4 节 · `src/index.ts:73` |
| K3 | token 估算是子路径导出的纯函数（`/estimate`），不碰 ctx、不需要装配 | 第 5 节 · `src/index.ts:103` |
| K4 | pruner 改的是模型可见历史：影子计价 + replace 事件，不在 post-execute 链上 | 第 6 节 · `src/index.ts:115` |
| K5 | `session.append` 必须带第三个参数 `{ surfaceOp }`，漏了直接抛错 | 第 6 节 · `src/index.ts:132` |
| K6 | spill 用 `prepend + next` 挂链：先收下游决定再计价，超预算才落盘 | 第 7 节 · `src/index.ts:181` |
| K7 | spill 需要会话 owner（`exec.agent.session.header.id`），没有就 warn 并保留内联内容 | 第 7 节 · `src/index.ts:175` |
| K8 | 模型可见历史是日志的投影：`readSurface()` 返回折叠后的模型可见事件序列 | 第 8 节 · `src/index.ts:144` |
| K9 | 配置层的 `disabled: true` = 换一个机制组合：同一份 patch + 不同 overlay = 不同树 | 第 7 节 · `src/index.ts:166` |
| K10 | 自写工具也走声明式：patch 清单一行 + `inject: ['tools']`，注册随 fiber 回收 | 第 2 节 · `src/plugins/big-text.ts:20` |
| K11 | 批接口是真实协议形状：`calls[].arguments` 是 JSON 字符串，`ToolCallId` 是品牌类型 | 第 7 节 · `src/tools.ts:45` |
| K12 | 可控规模文本夹具：词互不相同，重复字符会被估算器压得很低、测不出真实压力 | 第 5 节 · `src/seam.ts:17` |

## 1 机制：装配层可逆，节流层留痕

**考点** —— K1

- **装配层**：System Prompt 由有序 section 与变量拼装，工具 schema 随 agent 装配，运行时上下文作为快照注入。
- **节流层**：三件配套机制控制进入窗口的字节数——token 计量（token-meter）、超长工具结果裁剪（tool-result-pruner）、大输出溢写（spill-policy）。

每个贡献都可逆，靠的不是框架特判，就是 cordis 的 effect（`system-prompt/src/index.ts:550-558`）：

```ts
  section(section: PromptSection): () => void {
    if (!Number.isFinite(section.order)) {
      throw new TypeError(`prompt section "${section.name}" order must be a finite number`)
    }
    if (section.retirement?.trim().length === 0) {
      throw new TypeError(`retirement for prompt section "${section.name}" requires nonempty literal text`)
    }
    const registration: SectionRegistration = { definition: section }
    const retirementOrder = this.retirementOrder
    return this.layers.effect(this.ctx, (layer) => {
      const registrations = layer.sections.get(section.name) ?? []
      layer.sections.set(section.name, registrations)
      registrations.push(registration)
      return () => {
        registration.disposedAt = retirementOrder.next++
        registrations.splice(registrations.indexOf(registration), 1)
        if (registrations.length === 0) layer.sections.delete(section.name)
      }
    }, { label: 'systemPrompt.section()' })
```

出处：`sources/deepseek-harness/packages/core/system-prompt/src/index.ts:550-568`

`layers.effect(...)` 把注册挂到调用方 fiber 的 effect 链上，返回的就是**精确的解除函数**——场景 ① 靠它把 section 摘掉。装配的产物是 `{ sections, tools }`：section 按 order 合并，工具 schema 来自当前装配范围。

## 2 装配清单：十行底座 + 五行经济学设施

**考点** —— K10

在 [dsh-tool-pipeline-demo](../D02-dsh-tool-pipeline-demo/README.md) 的十行底座上追加五行，并把 word-count 换成 big-text，共 **15 行**。下表只列本示例新增/替换的部分：

| 行 id | 包 | 说明 |
|---|---|---|
| `token-meter` | `@deepseek-ai/dsh-token-meter` | `static inject = ['sessionProjections']`；估算器在子路径 `/estimate` 导出 |
| `tool-result-pruner` | `@deepseek-ai/dsh-compaction-tool-result-pruner` | `static inject = ['tokenMeter']`；thresholdChars 8192 / headChars 4096 / tailChars 1024 |
| `spill-local` | `@deepseek-ai/dsh-spill-local` | 溢写存储后端，提供 `spillStore` |
| `spill-policy` | `@deepseek-ai/dsh-spill-policy` | `inject = ['tools']`；maxInlineTokens 12500 |
| `session-query-sqlite` | `@deepseek-ai/dsh-session-query-sqlite` | `static inject = ['sessions']`；`:memory:` + `openAt: never`，进程退出即消失 |
| `big-text` | `./src/plugins/big-text.ts` | 自写工具插件；可控大小文本，两棵树都带上 |

自写插件也走声明式——patch 清单里一行，boot 后两棵树都带上：

```yaml
    # 自写工具插件也走声明式：两棵树都带上，S5 在第二棵树上调用。
    - id: big-text
      name: ./src/plugins/big-text.ts
```

出处：`examples/D03-dsh-context-demo/cordis.patch.yml:66-68`

两棵树：`cordis.yml` 根配置是空的 `[]`，装配全部来自 `cordis.patch.yml`；第二棵树 = 同一份 patch + `cordis.noprune.yml` overlay（把 pruner `disabled: true`）。同一个 runner 先在第一棵树跑完 ①～④、⑥ 并 dispose，再 boot 第二棵树跑 ⑤——所以输出顺序是 ①②③④⑥⑤。

## 3 场景①：section 装配——注册即是可逆 effect

**考点** —— K1

**装配**——`system-prompt` 行来自 patch 清单，示例自身不带任何 section 声明，全部在运行时注册。

**驱动**——注册一个 section、装配、再解除：

```ts
console.log('\n=== S1 system prompt：section 装配与可逆注册 ===')
const removeSection = ctx.systemPrompt.section({
  name: 'demo:context',
  order: 1500,
  text: '本节由运行时注册：dsh 把 System Prompt 的每一段都当作可寻址的贡献。',
})
const assembly = await ctx.systemPrompt.assemble()
console.log(`section 数：${assembly.sections.length}`)
assembly.sections.forEach((section, index) => {
  console.log(`  #${index} [${section.name}] text=${preview(section.text) || '(空)'}`)
})
assert(assembly.sections.some(s => s.name === 'demo:context'), '运行时注册的 section 未出现在装配结果里')
console.log(`工具 schema：${assembly.tools.map(tool => tool.name).join(', ')}`)
removeSection()
const after = await ctx.systemPrompt.assemble()
assert(!after.sections.some(s => s.name === 'demo:context'), '移除 section 后仍在')
console.log('移除后 section 已消失（注册是可逆 effect）')
```

出处：`examples/D03-dsh-context-demo/src/index.ts:54-70`（锚点 [K1] 在 :52）

**实测**：

```text
=== S1 system prompt：section 装配与可逆注册 ===
section 数：4
  #0 [harness:identity] text=You are an AI agent powered by DeepSeek Harness.
  #1 [deployment:persona-prefix] text=(空)
  #2 [demo:context] text=本节由运行时注册：dsh 把 System Prompt 的每一段都当作可寻址的贡献。
  #3 [deployment:persona-suffix] text=(空)
工具 schema：big_text
移除后 section 已消失（注册是可逆 effect）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 3–10 行）

**机制**——`section()` 返回精确的 disposer，`assemble()` 每次重新收集。实测里的三行各答一问：

- **4 个 section 从哪来**——3 个是 `SystemPrompt` 服务**构造时自己注册的**（`system-prompt/src/index.ts:456-473`）：`harness:identity`（`includeHarnessIdentity` 默认开，order −1000）、`deployment:persona-prefix`（order 0）与 `deployment:persona-suffix`（order 10200）。部署 persona 片段默认空文本，但**占位在位**——配置层写上 `personaPrefix` / `personaSuffix` 立即有内容。第 4 个才是本场景运行时注册的 `demo:context`（order 1500）。
- **为什么不打印 order 的具体值**——`assemble()` 的产物**有意不带 order**：排序在装配内部消费掉了（`:659` 的 `comparePromptSections` 先比 order、相同再按名字），输出对象只保留 `name` 与求值后的 `text`（`:666-674`）——消费者只需要「排好序的内容」，`#` 序号就是 order 的可观察形式。中央位次表在 `SECTION_ORDERS`（`index.ts:136-173`）：−1000 / 0 / 1500 / 10200，与 `#0→#3` 的排列一一对应。
- **工具 schema 只有 `big_text`**——patch 里声明的 `big_text` 是全局视角下这棵树唯一的工具（带 agent 的装配见 [D02 篇](../D02-dsh-tool-pipeline-demo/README.md)）。

## 4 场景②：变量插值——未定义即硬错误

**考点** —— K2

**装配**——同一棵树上按顺序注册：`systemPrompt.variable('demo_stage', …)` 先在位，再注册两个 section——一个引用该变量（应插值成功），一个引用未注册变量（应在装配期硬错误）。

**驱动**——先注册变量与引用它的 section（应插值成功），再注册一个引用未注册变量的 section（应抛错）：

```ts
console.log('\n=== S2 变量插值：装配期求值，未定义变量直接抛错 ===')
const removeVariable = ctx.systemPrompt.variable('demo_stage', () => 'S2')
const removeVarSection = ctx.systemPrompt.section({
  name: 'demo:variable',
  order: 1501,
  text: '当前场景：{{demo_stage}}。这句话里的变量在装配期插值。',
})
const rendered = renderPrompt(await ctx.systemPrompt.assemble())
assert(rendered.includes('当前场景：S2'), '变量没有插值进 System Prompt')
console.log(`插值成功：${rendered.includes('当前场景：S2')}`)
const removeBroken = ctx.systemPrompt.section({
  name: 'demo:broken',
  order: 1502,
  text: '未定义变量：{{demo_missing}}',
})
let threw = false
try {
  renderPrompt(await ctx.systemPrompt.assemble())
} catch (error) {
  threw = true
  console.log(`未定义变量按预期报错：${error instanceof Error ? error.message.slice(0, 80) : ''}`)
}
assert(threw, '未定义变量应当让渲染失败')
removeBroken()
removeVarSection()
```

出处：`examples/D03-dsh-context-demo/src/index.ts:75-99`（锚点 [K2] 在 :73）

**实测**（最后一行末尾的空格来自 `error.message.slice(0, 80)`，不是排版痕迹）：

```text
=== S2 变量插值：装配期求值，未定义变量直接抛错 ===
插值成功：true
未定义变量按预期报错：unknown prompt variable "{{demo_missing}}" in section "demo:broken"; registered 
```

**机制**——`renderPrompt` 遇到未注册变量直接抛 `unknown prompt variable "{demo_missing}" in section "demo:broken"; registered variables: …`（`system-prompt/src/index.ts:374`），而不是把 `{x}` 原样送给模型。上下文里的每个占位符都必须有出处——这和 boot 的 fail-loud 是同一个思路。

## 5 场景③：token 估算——子路径导出的纯函数

**考点** —— K3、K12

**装配**——不新增装配：复用场景②的同一棵树，token 估算是从 `context` 包里直接导入的纯函数，不需要装配任何东西。

**驱动**——同一个 `makeText` 产出的短/长文本各估一次：

```ts
console.log('\n=== S3 token 估算：estimateContent ===')
const shortText = makeText(50)
const longText = makeText(3000)
const shortTokens = estimateContent([{ type: 'text', text: shortText }])
const longTokens = estimateContent([{ type: 'text', text: longText }])
console.log(`50 词（${shortText.length} 字符）≈ ${shortTokens} token`)
console.log(`3000 词（${longText.length} 字符）≈ ${longTokens} token`)
assert(longTokens > shortTokens, '更长的文本应当估算出更多 token')
```

出处：`examples/D03-dsh-context-demo/src/index.ts:105-112`（锚点 [K3] 在 :103）

**实测**：

```text
=== S3 token 估算：estimateContent ===
50 词（339 字符）≈ 89 token
3000 词（25889 字符）≈ 6477 token
```

**机制**——估算器是从 `@deepseek-ai/dsh-token-meter/estimate` 子路径导入的纯函数。夹具词互不相同是刻意的（锚点 [K12] 在 `src/seam.ts:17`）：重复字符会被估算器压得很低，测不出真实压力。注意这是「估算」——真实计量发生在每次请求后，由 token-meter 记录。

## 6 场景④：裁剪——pruner 改的是模型可见历史

**考点** —— K4、K5

**装配**——patch 里的 pruner 行（阈值与头尾预算都在配置层）：

```yaml
    # 超长工具结果裁剪：改的是模型可见历史（不是 post-execute 监听），
    # compaction-basic 每次请求前调 pruneSession：影子计价 + replace 事件。
    - id: tool-result-pruner
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
      config:
        thresholdChars: 8192
        headChars: 4096
        tailChars: 1024
```

出处：`examples/D03-dsh-context-demo/cordis.patch.yml:41-48`

**驱动**——往日志追加一条超大 `tool/result`，再调 `pruneSession`：

```ts
console.log('\n=== S4 tool-result-pruner：真实触发模型可见历史裁剪 ===')
const handle4 = await ctx.agents.create({
  sessionId: SessionId(`context-prune-${Date.now().toString(36)}`),
  meta: { cwd: process.cwd() },
})
const session4 = handle4.agent.session
const callId = ToolCallId(`demo-prune-${Date.now().toString(36)}`)
const bigMessage: ToolResultMessage = {
  id: MessageId(`demo-prune-msg-${Date.now().toString(36)}`),
  role: 'tool',
  toolCallId: callId,
  isError: false,
  source: { kind: 'tool', callId },
  content: [{ type: 'text', text: longText }],
}
session4.append('tool/result', { turn: 0, step: 0, message: bigMessage }, { surfaceOp: 'append' })
const pruneResult = ctx.toolResultPruner.pruneSession(session4)
console.log(`pruned 条数：${pruneResult.pruned.length}，charsRemoved = ${pruneResult.charsRemoved}`)
for (const p of pruneResult.pruned) {
  console.log(`  seq ${p.originalSeq} → ${p.replacementSeq}：${p.charsBefore} → ${p.charsAfter} 字符`)
}
assert(pruneResult.pruned.length === 1 && pruneResult.charsRemoved > 0, '裁剪没有发生')
```

出处：`examples/D03-dsh-context-demo/src/index.ts:117-140`（锚点 [K4] 在 :115）

**实测**：

```text
=== S4 tool-result-pruner：真实触发模型可见历史裁剪 ===
pruned 条数：1，charsRemoved = 20730
  seq 0 → 2：25889 → 5159 字符
```

**机制**——**pruneSession**`ToolResultPruner`（`compaction-tool-result-pruner/src/index.ts:44`）**没有任何 `ctx.on`**，它是纯服务，提供 `pruneSession(session)`。它做三件事：

1. 遍历当前模型可见历史里的 `tool/result` 节点；
2. 超过 thresholdChars 的按 head/tail 预算确定性裁剪；
3. **影子计价**：先追加一条 `compaction/prune` 事件（用 tokenMeter 给被影子节点计价），再紧挨着追加替换的 `tool/result`，用 `surfaceOp: { op: 'replace', startSeq, endSeq }` 引用被替换节点。

所以 `seq 0 → 2` 中间隔的那条就是影子事件，裁剪后的长度正是 head 4096 + tail 1024 + 省略通知。替换保留完整事件数据、只改 content 并引用原节点——**重放可以恢复替换输入**。调用方是 compaction-basic：每次请求前 `ctx.get('toolResultPruner')?.pruneSession(agent.session)`，所以裁剪发生在「历史进入下一次请求」的路上，不是工具执行的那一刻。
想手动触发就要按上面的形状追加：`tool/result` 是 surface-eligible 事件，`session.append` 漏掉第三个参数 `{ surfaceOp: 'append' }` 会直接抛 `requires a surfaceOp marker`（锚点 [K5] 在 `src/index.ts:132`）。

## 7 场景⑤：溢写——prepend + next，与 pruner 无关

**考点** —— K6、K7、K9、K11

![D03 · S5 溢写调用链：callTool → post-execute 瀑布 → spill-policy → 模型可见](diagrams/spill-chain.svg)

交互版：[spill-chain.html](diagrams/spill-chain.html) · IR 源：[spill-chain.architecture.json](diagrams/spill-chain.architecture.json)

**读图**——左列是装配与调用（清单 → `boot() #2` → `callTool` → 批接口 → big_text），中列进入 `tools/post-execute` 瀑布；右列是 spill-policy 拿到决定后的四步：第一环先 `await next()` 收下游 accept，再在 `bound()` 里计价（超 `maxInlineTokens: 12500` 才动手）→ 全文经 `spillStore.saveText()` 落盘、换回 `SpillRef` → `retainContent()` 把剩余预算对半分给头尾、二分截断 → 拼成「头 + `[...]` + 尾 + 通知」作为 `decision.content` 沉回场景代码。「模型可见」的字节数没有任何一处直接配置——它就是这四步的产物。虚线那格是 `tool-result-pruner`：被 noprune overlay 关掉、不在这条链上。

**对齐**——图里 `big_text 执行 → tools/post-execute` 那条边在源码里**没有对应的调用语句**：瀑布入口在 `await callTool(...)` 内部，场景代码从没有一句「进入 post-execute」。真实交棒是：`callTool`（[src/index.ts:183](src/index.ts#L183)）→ `ctx.tools.execute()`（[src/tools.ts:47](src/tools.ts#L47)）→ 执行器 `prepare()`（`core/tools/src/batch.ts:159`，pre-execute + guard 在这里）→ `dispatch()`（`batch.ts:163`）→ `tools/execute` waterfall（`core/tools/src/pipeline.ts:306`）→ 工具体 `tool.execute()`（`pipeline.ts:280`，big_text 在这里返回超长文本）→ `complete()`（`batch.ts:144`）→ `postExecute()`（`pipeline.ts:361`）→ `ctx.waterfall(…, 'tools/post-execute', …)`（`pipeline.ts:495`）——**这一行才是瀑布被触发的地方**，而它离场景代码隔着执行器与批调度两层调用。

**推论**——`await callTool(...)` 恢复执行时瀑布已经跑完，所以 [src/index.ts:186](src/index.ts#L186) 打印的 `huge.content` 是产物而不是原值，后面三条断言读的也是产物；想观察瀑布本身只能挂一个监听器（`ctx.on('tools/post-execute', …)`）。反过来，没走到 `dispatch()` 的调用（guard 拒绝、审批拒绝、pre-execute 抛错）在 `complete()` 里按 `final-result` 直接 `finish()`（`pipeline.ts:344-346`），根本不进这条瀑布。

**装配**——spill-policy 行，以及第二棵树的 overlay：

```yaml
    # 大输出溢写：超过内联 token 预算的结果落到文件，模型只看到预览 + 路径。
    - id: spill-policy
      name: '@deepseek-ai/dsh-spill-policy'
      config:
        maxInlineTokens: 12500
```

出处：`examples/D03-dsh-context-demo/cordis.patch.yml:53-57`

```yaml
# 第二棵树的 overlay：禁用 pruner，演示配置层 disabled 开关。
# rc.3 实测：pruner 改的是模型可见历史，不在 tools/post-execute 链上，
# 所以它在位与否都不影响 spill 触发（探针验证：两棵树 huge 输出同样溢写）。
# 保留第二棵树是为了展示「同一份 patch + 不同 overlay = 不同机制组合」。
- id: tool-result-pruner
  disabled: true
```

出处：`examples/D03-dsh-context-demo/cordis.noprune.yml:1-6`

**驱动**——boot 第二棵树（同一份 patch + noprune overlay），带 agent 调一次 huge：

```ts
console.log('\n=== S5 spill-policy：真实触发溢写（第二棵树禁用 pruner）===')
const ctxB = await boot(
  'dsh-context-demo', CONFIG,
  [...patches(), ...loadOverlayPatches('dsh-context-demo', NOPRUNE)],
  undefined, BASE_URL,
)
// big_text 工具由 patch 清单声明，boot 后已在位。
// [K7] spill 需要会话 owner（exec.agent.session.header.id）：不传 agent 会 warn
// 并保留内联内容——所以这里建一个带 session 的 agent 再调。
const handleB = await ctxB.agents.create({
  sessionId: SessionId(`context-spill-${Date.now().toString(36)}`),
  meta: { cwd: process.cwd() },
})
// [K6] spill 挂在 tools/post-execute 上（prepend + next）：先 await next() 收下游决定，
// 再按 maxInlineTokens 预算计价——超出预算才落盘，头尾保留 + 超出部分写文件。
const huge = await callTool(ctxB, 'big_text', { size: 'huge' }, handleB.agent)
assert(!huge.isError, `huge 调用失败：${huge.content}`)
const hugeOriginal = makeText(16000)
console.log(`原始文本 ${hugeOriginal.length} 字符 → 模型可见 ${huge.content.length} 字符`)
console.log(`模型可见头部：${preview(huge.content, 80)}`)
console.log(`模型可见尾部：${preview(huge.content.slice(-260), 260)}`)
// spill 的保留策略是"头尾 + 溢写通知"，内联预算 maxInlineTokens 内的内容仍保留，
// 所以压缩比不是数量级而是"超出预算的部分落盘"。
assert(huge.content.length < hugeOriginal.length, '溢写没有发生')
const pathMatch = huge.content.match(/[A-Za-z]:[\\/][^\s'"]+|\/[^\s'"]+spill[^\s'"]*/)
assert(pathMatch !== null, '溢写通知里没有文件路径')
const spilled = pathMatch![0].replace(/[.'")\]]+$/, '')
console.log(`溢写文件存在 = ${existsSync(spilled)}（${spilled}）`)
assert(existsSync(spilled), '溢写文件应当落盘')
await handleB.dispose()
```

出处：`examples/D03-dsh-context-demo/src/index.ts:168-197`（锚点 [K6] 在 :181）

**实测**：

```text
=== S5 spill-policy：真实触发溢写（第二棵树禁用 pruner）===
原始文本 148889 字符 → 模型可见 49932 字符
模型可见头部：word0 word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word1…
模型可见尾部：rd15996 word15997 word15998 word15999 (Omitted 99189 bytes. Full formatted result stored at: C:\Users\feuye\AppData\Local\Temp\dsh-spill-G5qcsc\session-6fadfa996b00\1d3a0c7367fb-big_text.txt. Use read with offset/limit, or grep this path to search within it.)
溢写文件存在 = true（C:\Users\feuye\AppData\Local\Temp\dsh-spill-G5qcsc\session-6fadfa996b00\1d3a0c7367fb-big_text.txt）
```

**机制**——`spill-policy` 的监听器是 `ctx.on('tools/post-execute', …)`（`spill-policy/src/index.ts:134`），注册时带 `{ prepend: true }`（同文件 `:151`），第一句就是 `await next()`：

```ts
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
```

出处：`sources/deepseek-harness/packages/spill/spill-policy/src/index.ts:134-135`

先拿到下游整条链的决定、再对结果计价，所以它排在最前面却看得到最终内容。

两条硬约束：结果估算超过 maxInlineTokens 才动手；**必须有会话 owner**（`exec.agent?.session.header.id`），否则 warn 一声保留内联内容。落盘走 `spillStore.saveText()`，文件在系统临时目录的 `dsh-spill-*` 私有根下按会话分目录；模型看到的是「头 + 尾 + 溢写通知（含精确字节数与文件路径）」，并提示用 read offset/limit 或 grep 取回全文。一个细节：通知里的路径后面紧跟句号，用正则提取要把句末 `.` 一起剥掉，否则 `existsSync` 差一个字符判 false。

本节三个锚点各说一件事：**会话 owner**（锚点 [K7] 在 `src/index.ts:175`）决定 spill 有没有落盘对象；**`prepend + next` 的挂链方式**（锚点 [K6] 在 `src/index.ts:181`）决定它排最前面却看得到最终内容；**第二棵树**（锚点 [K9] 在 `src/index.ts:166`）演示「同一份 patch + 不同 overlay = 不同树」。批接口那一跳的协议形状（锚点 [K11] 在 `src/tools.ts:45`）见 [D02 篇](../D02-dsh-tool-pipeline-demo/README.md) 的同一处封装。

## 8 场景⑥：模型可见历史——日志的投影

**考点** —— K8

**装配**——`session-query-sqlite` 行：

```yaml
    # 会话查询索引：内存 SQLite，进程退出即消失，不落盘。
    - id: session-query-sqlite
      name: '@deepseek-ai/dsh-session-query-sqlite'
      config:
        path: ':memory:'
        openAt: never
```

出处：`examples/D03-dsh-context-demo/cordis.patch.yml:59-64`

**驱动**——建一个空会话，直接读它的可见历史：

```ts
console.log('\n=== S6 会话历史折叠为模型可见历史 ===')
const handle = await ctx.agents.create({
  sessionId: SessionId(`context-surface-${Date.now().toString(36)}`),
  meta: { cwd: process.cwd() },
})
const surface = await ctx.sessionQuery.readSurface(handle.agent.session.id)
console.log(`会话 ${handle.agent.session.id} 的模型可见历史：${surface.events.length} 条`)
await handle.dispose()
```

出处：`examples/D03-dsh-context-demo/src/index.ts:155-162`（锚点 [K8] 在 :144）

**实测**：

```text
=== S6 会话历史折叠为模型可见历史 ===
会话 context-surface-mx5sqa0a 的模型可见历史：0 条
```

**机制**——`sessionQuery.readSurface(sessionId)` 返回**会话历史折叠后的模型可见事件序列**。`0 条` 是真的：新建会话还没有任何事件。node:sqlite 在 Node 26 与 Bun 1.4.5 上都可用，这一行不需要任何运行时补丁。真实 turn 的事件流见 [D06 篇](../D06-dsh-session-demo/README.md) 与 [D07 篇](../D07-dsh-trajectory-probe-demo/README.md)。

**「模型可见历史」到底指什么**——这个词在本篇 S6、[D06 篇](../D06-dsh-session-demo/README.md) 的 S5、[D07 篇](../D07-dsh-trajectory-probe-demo/README.md) 的 S4 都出现，指的是同一件事，但容易和两个邻居混淆。分三层看：

| 概念 | 定义 | 谁读它 |
|---|---|---|
| 日志（log） | `session.append()` 写入的 append-only 事件流；turn/step 边界、工具调用、请求头、遥测都在里面 | 运维、审计、回放 |
| 模型可见历史（surface） | 日志按 `surfaceOp` 折叠后的**模型可见消息序列**；只有 `system/message`、`user/message`、`assistant/message`、`tool/result` 四类能进 | 下一次模型请求 |
| 渲染视图（view） | 把可见历史逐条打印成人能读的几行；D07 的 `--surface` 就是它 | 学习者、排障 |

代码与会话格式里它仍叫 `surface`（`readSurface`、`surfaceOp`）——那是已发布格式的字段名，不改；「模型可见历史」是给人读的名字。

三点容易误会：

- **它是投影，不是过滤。** `replace` 事件（压缩、裁剪）会顶替被遮蔽区间的节点位置，所以可见历史按 **model-history 顺序**排列、节点 seq 不一定单调，被遮蔽的原始事件在可见历史里消失但在日志里保留。
- **它只服务下一次请求。** 人回看历史时应该看到被压缩掉的消息，所以上游另给了 `isAppendSurfaceEvent()` 作为 transcript 的素材——可见历史不能拿来当聊天记录。
- **空会话读到 0 条是正确结果**：`agents.create()` 只建会话壳，没有 turn 也就没有消息事件可折叠。跑过真实 turn 之后，同一份日志会折出提示词、用户消息、助手消息与工具结果——D06 的 17 → 5、D07 的 25 → 7 都是同一规则的实例。

判断进不进可见历史只有一条规则：**类型属于四类消息事件，且带 `surfaceOp`**。`turn/start`、`step/*`、`request/header` 是运行时记账，`assistant/attempt` 是失败的模型尝试，都不进可见历史。

## 9 运行

```bash
cd examples/D03-dsh-context-demo
pnpm install             # 21 依赖精确 pin（含自动安装的 peer）
pnpm start               # Node：六场景全离线，末行 CONTEXT_DEMO_OK
pnpm run start:bun       # Bun：不挂 ptc/subprocess，无需任何补丁
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
```

`pnpm start` 直接跑 `src/index.ts`，入口是官方 `boot()`：根配置留空，装配全部来自 patch。第 3～8 节的六段实测就是完整输出，按运行顺序 ①②③④⑥⑤ 拼接（两棵树的先后见第 2 节），末行 `CONTEXT_DEMO_OK`。双运行时正文逐行一致，只有首行 runtime 标识、随机会话 id 与溢写临时目录名不同。big-text 插件的 `makeText(words)` 产出 `word0 word1 …` 逐词编号：medium（3000 词）超过 pruner 的 8192 字符阈值但低于 spill 的 12500 token 预算，huge（16000 词）超过 spill 预算；`callTool` 封装与 [D02 篇](../D02-dsh-tool-pipeline-demo/README.md) 同一套思路（批接口、JSON 字符串参数、可选 agent）。


（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）
## 10 文件与验证

```text
D03-dsh-context-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 21 依赖精确 pin；tsconfig 只做类型检查
├── cordis.yml                # []：根配置留空
├── cordis.patch.yml          # 15 行装配清单（第 2 节表 + 各场景摘录）
├── cordis.noprune.yml        # 第二棵树：disabled: true 关掉 pruner
├── src/
│   ├── index.ts              # 六场景主程序，191 行；各段驱动见第 3～8 节
│   ├── tools.ts              # 单次调用封装（批接口 → 一次调用，84 行）
│   ├── seam.ts               # 可控规模文本夹具（21 行）
│   └── plugins/big-text.ts   # 可控大小文本工具，40 行
└── diagrams/                 # 上下文装配图：SVG / 交互 HTML / IR
```

验证即「运行」节的同一套命令：`pnpm start` 末行 `CONTEXT_DEMO_OK`，Bun 版除 runtime 标识、会话 id 与溢写目录名外逐行相同。

示例不依赖任何环境变量、端口或外部服务。运行时状态落在工程内 `.dsh-home/`（已 gitignore），溢写文件落在系统临时目录的 `dsh-spill-*` 私有根下。

## 11 延伸阅读

提示装配、工具结果与上下文节流的逐行实现：[system-prompt 包](../../sources/deepseek-harness/packages/core/system-prompt/src/index.ts)与 [llm 包](../../sources/deepseek-harness/packages/llm/llm/src/index.ts)。裁剪与溢写的策略本体：[compaction-tool-result-pruner](../../sources/deepseek-harness/packages/compaction/compaction-tool-result-pruner/src/index.ts)、[spill-policy](../../sources/deepseek-harness/packages/spill/spill-policy/src/index.ts)。

## 12 本篇不覆盖

- **`compaction-basic` 的摘要压缩与 `compaction-image-offload` 的图片外置**：行为与可比较 token 数在 [D20 篇](../D20-dsh-reliability-demo/README.md)；本篇只演 `tool-result-pruner` 与它在请求路径上的位置。
- **自动压缩触发**（pressure / context-overflow / 模型切换）：D20 只演手动 `compactNow()`，自动路径读 `sources/deepseek-harness/packages/compaction/**`。
- **otel 遥测与 session-stats 的口径对照**：[D16 篇](../D16-dsh-perf-metrics-demo/README.md)。
- **`spill` 的落盘策略细节**（保留头尾字节数、多字节截断）：本篇只演示溢写发生，策略读 `packages/spill/spill-policy`。

## 13 小结

十二个知识点见 §0 清单。装配层与节流层各管一件事：前者让 System Prompt 的每一段都可寻址、可撤销，后者让进入窗口的字节数有账可查——裁剪、溢写、计量各留痕。

上一篇：[D02 · dsh 的工具管线示例](../D02-dsh-tool-pipeline-demo/README.md) ｜ 下一篇：[D04 · dsh 的模型接入示例](../D04-dsh-llm-adapter-demo/README.md)
