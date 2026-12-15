# D02 · dsh 的工具管线示例

本示例把「模型能调用工具」拆成一条五段管线：**注册 → 可见性 → pre-execute → execute → post-execute → result**。管线两侧各有一层：左边的观察面（`tools/change`、`tools/execute`、`tools/result` 三个事件）与右边的呈现面（`presentCall` / `presentResult`），外加一条装配顺序（`toolOrder`）。九个场景全部用行句柄开关驱动，代码里没有一处 `ctx.plugin()`；全程离线、不经过模型、不需要 key。

版本面 `@deepseek-ai/*` 0.3.0-rc.2、`@deepseek-ai/cordis` 4.2.0；Node 与 Bun 输出逐行一致（首行 runtime 标识除外）。

> 源码引用约定：`agent/src/index.ts`、`tools/src/index.ts` 这类裸路径均指本仓快照 [`sources/deepseek-harness/packages/`](../../sources/deepseek-harness/packages) 下的同名包目录；行号按该快照核对（与本示例安装的 `@deepseek-ai/*` 0.3.0-rc.2 同版），升级后行号会漂，按符号名找。

> **先跑起来**
>
> ```bash
> cd examples/D02-dsh-tool-pipeline-demo
> pnpm install
> pnpm start          # 打印 S1–S9 九段：工具注册、可见性、三个工具事件 + 跑 16 条断言
> ```
>
> **学完你能** —— 在 dsh 里注册一个自己的工具，并用 pre-execute / post-execute 两个缝拦截它的执行。
> **前置** —— D01（boot 装配）；全程离线，不需要 key。

![D02 · 工具管线：注册与回收 → 可见性 → pre-execute → guard → post-execute](diagrams/tool-pipeline.svg)

交互版：[tool-pipeline.html](diagrams/tool-pipeline.html) · IR 源：[tool-pipeline.architecture.json](diagrams/tool-pipeline.architecture.json)

## 0 知识点清单

本篇 十二 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 注册是 effect：行禁用即反注册，热重载不需要任何额外代码 | 第 4 节 · `src/index.ts:79` · `src/plugins/word-count.ts:21` |
| K2 | pre-execute 是 waterfall：返回决定即认领，`next()` 交给下一个监听 | 第 5 节 · `src/index.ts:99` |
| K3 | post-execute 改的是「模型可见内容」，规范值不变 | 第 6 节 · `src/index.ts:119` |
| K4 | restrict 单向收紧、必须 scoped、不外溢全局 | 第 7 节 · `src/index.ts:138` |
| K5 | guard 单调：只能拒绝不能放行，监听顺序不承担安全责任 | 第 8 节 · `src/index.ts:162` |
| K6 | `tools/change` 没有 payload：「什么变了」只能观察者自己 diff 快照 | 第 9 节 · `src/observers.ts:105` |
| K7 | 一次调用两个观察点：`tools/execute` 在 post-execute 之内层，`tools/result` 在其后且已冻结；被拒绝的调用没有 execute、但一定有 result | 第 10 节 · `src/index.ts:215` · `src/observers.ts:120` |
| K8 | presentation 是纯投影：diff / generic / 省略回落三种走法，只影响显示 | 第 11 节 · `src/plugins/tool-shelf.ts:74` |
| K9 | toolOrder 是 systemPrompt 的装配配置：未配置按字典序、`<unlisted-tools>` 必现一次、未注册名字 fail-loud | 第 12 节 · `src/index.ts:312` |
| K10 | 规范值与渲染内容分界：`execute` 返回规范值，`output.render` 产出模型可见内容 | 第 3 节 · `src/plugins/word-count.ts:31` |
| K11 | 自写插件也走声明式：patch 清单一行 + 运行时行句柄开关，代码里没有一处 `ctx.plugin()` | 第 2 节 · `src/index.ts:63` |
| K12 | 批接口是真实协议形状：`calls[].arguments` 是模型产出的 JSON 字符串，`ToolCallId` 是品牌类型 | 第 3 节 · `src/tools.ts:39` |

## 1 机制：权限为什么不能写死在工具实现里

```text
注册（register）→ 可见性（schemas / restrict）→ pre-execute（waterfall）
→ execute → post-execute（waterfall）→ result
```

同一个工具需要按会话、按 agent、按模式给出不同结论，而工具实现只有一份——所以每个控制面都必须能单独干预：

| 控制面 | 问题 | 干预点 | 归属 |
|---|---|---|---|
| 注册 | 这个工具存在吗 | `ctx.tools.register` | 工具插件 |
| 可见性 | 这个 agent 看得见它吗 | `ctx.tools.restrict`（只 scoped、只收紧） | 执行器 |
| 执行前 | 这次调用放不放行 | `tools/pre-execute`、`ctx.tools.guard` | 执行器 |
| 执行后 | 模型看到的还是原始结果吗 | `tools/post-execute` | 执行器 |
| 观察 | 这次调用发生了什么 | `tools/change` / `execute` / `result` | 执行器（三个事件） |
| 呈现 / 排序 | 同一结果怎么给人看、按什么顺序交给模型 | `presentCall` / `presentResult`、`toolOrder` | 工具定义 / 提示装配 |

一句话：**事件属于执行器，呈现属于工具定义，排序属于提示装配**。三者拆开后，换 UI 不用改工具、改顺序不用改执行器、加观察者不用动任何一边。

执行器里的两处缝（`core/tools/src/pipeline.ts`）：

```ts
      const result = await this.ctx.waterfall(
        carrier, 'tools/execute', mutableExec,
        () => this.dispatchToolBody(mutableExec),
      )
      const normalized = this.normalizeDispatchResult(exec, result)
```

出处：`sources/deepseek-harness/packages/core/tools/src/pipeline.ts:425-429`

```ts
    const callbacks = this.ctx.events.dispatch('emit', [
      scopeTarget(this.tools, exec.agent), 'tools/result', exec, result,
    ])
```

出处：`sources/deepseek-harness/packages/core/tools/src/pipeline.ts:543-545`

## 2 装配：一棵11行的最小树

**考点** —— K11

`cordis.patch.yml` 在 [dsh-boot-demo](../D01-dsh-boot-demo/README.md) 的四行基础设施上追加7行：

|  | 行 id | 包 | 为什么需要 |
|---|---|---|---|
| 1 | `session` | `@deepseek-ai/dsh-session` | SessionStore，agent 的会话底座 |
| 2 | `session-projection` | `@deepseek-ai/dsh-session-projection` | 提供 `sessionProjections` 服务 |
| 3 | `agent` | `@deepseek-ai/dsh-agent` | `AgentRegistry.static inject = ['sessionProjections']`（core/agent/src/index.ts:247） |
| 4 | `llm` | `@deepseek-ai/dsh-llm` | agent-loop 的 inject 成员；本示例只用它的 `ToolCallId` 品牌类型 |
| 5 | `agent-loop` | `@deepseek-ai/dsh-agent-loop` | **注册 AgentFactory**。`AgentLoop.static inject = ['agents','sessions','llm','tools','systemPrompt','sessionProjections']`（core/agent-loop/src/index.ts:291） |
| 6 | `word-count` | `./src/plugins/word-count.ts` | 自写工具插件，`disabled: true`，S1～S5 由运行时开关驱动 |
| 7 | `tool-shelf` | `./src/plugins/tool-shelf.ts` | 排序与呈现探针，四个工具、`disabled: true`，S6～S9 用 |

`agent` 与 `agent-loop` 分离是硬约束：只挂前者，`agents.create()` 直接抛 `no agent factory registered (load an agent-loop plugin)`——与 tools / tool-registry-native 的分离是同一个手法。最后两行是本篇的装配原则：**自写插件也走声明式**，挂载与回收交给 loader，场景代码只做开关：

```yaml
    # 自写工具插件也走声明式：初始禁用，场景由运行时开关驱动
    - id: word-count
      name: ./src/plugins/word-count.ts
      disabled: true

    # 排序与呈现探针：四个工具（note_write / probe_zeta / note_read / probe_alpha），
    # 注册顺序刻意非字典序，供 toolOrder 与 presentation 两个场景使用。
    - id: tool-shelf
      name: ./src/plugins/tool-shelf.ts
      disabled: true
```

出处：`examples/D02-dsh-tool-pipeline-demo/cordis.patch.yml:45-54`

`pnpm start` 直接跑 `src/index.ts`，入口是官方 `boot()`（dsh 生态的声明式装配入口，读 cordis.yml 与 patch 清单建服务树）：

```ts
const ctx = await boot(
  'dsh-tool-pipeline-demo', CONFIG,
  loadOverlayPatches('dsh-tool-pipeline-demo', PATCH),
  undefined, BASE_URL,
)
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:48-52`

```ts
// [K11] 自写插件也走声明式：patch 清单里声明的行，按 options.id 找行句柄，
// 场景只做开关，挂载与回收都交给 loader——代码里没有一处 ctx.plugin()。
// 注意：ctx.loader.resolve(id) 只查根树，patch 行挂在 include 子树里会找不到，
// 所以这里递归遍历 entries() 按 options.id 匹配。
function rowOf(ctx: Context, id: string) {
  const entry = [...ctx.loader.entries()].find(row => row.options.id === id)
  if (!entry) throw new Error(`cordis.patch.yml 里没有 id=${id} 的行`)
  return entry
}

async function setRow(ctx: Context, id: string, enabled: boolean): Promise<void> {
  await rowOf(ctx, id).update({ disabled: !enabled })
  await ctx.loader.await()
}
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:63-76`（锚点 [K11] 在 :63）

## 3 工具插件与单次调用封装

**考点** —— K10、K12

`defineTool` 三段式里有一条重要分界：**规范值与渲染内容是两回事**——`execute` 返回 `{words, chars}`（审计、压缩、重放依赖它），`render` 把它变成模型可见的 `"3 词 / 31 字符"`。schema 还有两条硬要求：object 类型必须显式写 `additionalProperties`，必填字段写在各 property 的 `required: true` 上。插件 `inject: ['tools']` 也不是可选优化：反射代理强制访问控制，漏写会报 `cannot get property "tools" without inject`。

```ts
  ctx.tools.register(
    defineTool({
      name: 'word_count',
      description: '统计一段文本的单词数与字符数。',
      parameters: {
        text: { type: 'string', required: true, description: '要统计的文本' },
        caseSensitive: { type: 'boolean', description: '是否区分大小写（影响去重）' },
      },
      output: {
        // [K10] 规范值与渲染内容分界：schema 约束的是审计/压缩/重放依赖的规范值，
        // render 把它变成模型可见的文本——两者互不替代。
        // 两条硬要求：object 必须显式写 additionalProperties，必填字段写在各 property 的 required: true。
        schema: {
          type: 'object',
          properties: {
            words: { type: 'number', required: true },
            chars: { type: 'number', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: `${value.words} 词 / ${value.chars} 字符` }],
      },
      async execute(args: unknown) {
        const { text, caseSensitive } = args as { text: string; caseSensitive?: boolean }
        const source = caseSensitive === true ? text : text.toLowerCase()
        const words = source.trim() === '' ? 0 : source.trim().split(/\s+/).length
        return { words, chars: text.length }
      },
    }),
  )
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/plugins/word-count.ts:22-51`（锚点 [K10] 在 :31）

0.2.2 起 `ctx.tools.execute()` 的输入是**一整批模型原始调用**（`calls[].arguments` 是模型产出的 JSON 字符串，这是真实协议形状），`ToolCallId` 是品牌类型：

```ts
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: ToolCallId(`demo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`),
        name,
        arguments: args === undefined ? '{}' : JSON.stringify(args),
      },
    ],
    ...(agent === undefined ? {} : { agent }),
    signal: new AbortController().signal,
  })
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/tools.ts:47-58`（锚点 [K12] 在 :39）

三个事件各有各的派发方式，观察器把可观察字段抓成纯数据（`tool-shelf`、`index.ts` 与 `pipeline.test.ts` 共用同一份实现）：

```ts
export interface ToolTrace {
  readonly changes: ChangeObservation[]
  readonly dispatches: DispatchObservation[]
  readonly results: ResultObservation[]
  /** 三个事件的到达顺序（'execute' 先于 'result'；被拒绝的调用只有 'result'）。 */
  readonly order: ToolEventKind[]
  stop(): void
}
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/observers.ts:84-91`

`tools/execute` 是 waterfall，入口字段必须在 `await next()` 之前取——之后 `exec` 就被冻结了。

## 4 场景① S1：注册是 effect，行禁用即回收

**考点** —— K1

**装配**——第 2 节的 `word-count` 行（初始禁用），开关就是 `entry.update({ disabled })`。

**驱动**：

```ts
const before = ctx.tools.getAll().map(schema => schema.name)
console.log(`启用前工具数：${before.length}（word-count 行初始禁用）`)
await setRow(ctx, 'word-count', true)
const after = ctx.tools.getAll().map(schema => schema.name)
assert(after.includes('word_count'), 'word_count 未出现在可见工具里')
console.log(`启用后新增：${after.filter(n => !before.includes(n)).join(', ')}`)
const first = await callTool(ctx, 'word_count', { text: 'DeepSeek Harness 里每一次工具调用都是可观察的' })
assert(!first.isError, `工具调用失败：${first.content}`)
console.log(`调用结果：${first.content}`)
await setRow(ctx, 'word-count', false)
const recycled = ctx.tools.getAll().map(schema => schema.name)
assert(!recycled.includes('word_count'), '禁用之后工具仍在')
console.log(`禁用后工具集合已回收（${recycled.length} 个）`)
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:82-96`（锚点 [K1] 在 :79）

**实测**：

```text
=== S1 注册工具与 effect 回收 ===
启用前工具数：0（word-count 行初始禁用）
启用后新增：word_count
调用结果：3 词 / 31 字符
禁用后工具集合已回收（0 个）
```

**机制**——`ctx.tools.register()`（core/tools/src/index.ts:128）把注册挂进调用方 fiber 的 effect 链：销毁 fiber，工具自动从注册表消失，不需要任何「反注册」代码。

需要运行时寻址的 patch 行必须写显式 `id:`——`ctx.loader.resolve(id)` 只查根树的坑，见第 2 节 `rowOf()` 的注释。

「启用前工具数：0」值得注意：这棵最小树没有挂任何自带工具的插件（fs/shell/web 都不在），注册表是干净的，正好观察单个工具的完整生命周期。

## 5 场景② S2：pre-execute 是 waterfall，返回决定即认领

**考点** —— K2

**装配**——同 S1 的 `word-count` 行。

**驱动**——挂一个监听，对 `word_count` 直接返回 `deny`：

```ts
const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
  if (exec.name === 'word_count') {
    console.log(`pre-execute 拦截 ${exec.name}`)
    return { kind: 'deny', reason: '本场景规定：word_count 一律拒绝' }
  }
  return next()
})
const denied = await callTool(ctx, 'word_count', { text: 'should be denied' })
assert(denied.isError, 'deny 之后调用不应成功')
console.log(`模型看到的拒绝原因：${denied.content}`)
offPre()
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:105-115`（锚点 [K2] 在 :99）

**实测**：

```text
=== S2 pre-execute 权限门 ===
pre-execute 拦截 word_count
模型看到的拒绝原因：Error: 本场景规定：word_count 一律拒绝
```

**机制**——监听要么给出决定（`allow` / `deny` / `ask` / `cancel`），要么 `next()` 交给下一个；返回决定就「认领」，后面的监听不再运行。`deny.reason` 是**给模型看的**——模型要知道为什么被拒才能换个做法。`ask` 走人类审批（见 [D08 篇](../D08-dsh-hitl-demo/README.md)），`cancel` 直接中止。

坑：挂在根 ctx 上的监听不随插件 fiber 销毁，每个 `ctx.on` 都要拿 off 句柄手动解除，否则 S2 的 deny 会泄漏到 S3（症状是 S3 的「补充说明」追加在一条拒绝错误后面）。要么手动 off，要么把监听挂进插件 apply 随 fiber 回收。

## 6 场景③ S3：post-execute 改的是「模型可见内容」

**考点** —— K3

**装配**——同 S1。

**驱动**——返回 `{kind: 'accept', content}`，在原始内容后追加一句：

```ts
const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
  if (exec.name !== 'word_count') return next()
  // accept 的 content 字段整段替换模型可见内容。
  return {
    kind: 'accept',
    content: [...result.content, { type: 'text', text: '（本次结果由 post-execute 监听补充说明）' }],
  }
})
const appended = await callTool(ctx, 'word_count', { text: 'one two three' })
assert(appended.content.includes('post-execute'), 'post-execute 的补充没有出现在结果里')
console.log(`返回内容：${appended.content}`)
offPost()
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:123-134`（锚点 [K3] 在 :119）

**实测**：

```text
=== S3 post-execute 结果变换 ===
返回内容：3 词 / 13 字符 （本次结果由 post-execute 监听补充说明）
```

**机制**——`accept.content` **整段替换**模型可见内容，规范值不变。这就是「模型看到摘要、日志保存全文」的实现位置——结果裁剪与溢出策略都挂在这里（见 [D20 篇](../D20-dsh-reliability-demo/README.md)）。

## 7 场景④ S4：restrict 单向收紧，且必须 scoped

**考点** —— K4

**装配**——同 S1；场景里另建一个 agent，给它收紧可见工具。

**驱动**：

```ts
const handle = await ctx.agents.create({
  sessionId: SessionId(`pipeline-restrict-${Date.now().toString(36)}`),
  meta: { cwd: process.cwd() },
  setup: agentCtx => {
    // scoped 收紧只影响这个 agent 的下一轮装配。
    agentCtx.tools.restrict({ allow: ['word_count'] })
  },
})
const scoped = ctx.tools.getAll(handle.agent).map(schema => schema.name)
console.log(`该 agent 可见：${scoped.join(', ')}（${scoped.length} 个）`)
assert(scoped.length === 1 && scoped[0] === 'word_count', '收紧后的工具集合不符预期')
const stillAll = ctx.tools.getAll().map(schema => schema.name)
assert(stillAll.length === all.length, '全局工具集合被 scoped 收紧影响了')
console.log(`全局仍为 ${stillAll.length} 个（scoped 收紧不外溢）`)
await handle.dispose()
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:144-158`（锚点 [K4] 在 :138）

**实测**：

```text
=== S4 按 agent 收紧可见工具 ===
全局可见工具数：1
该 agent 可见：word_count（1 个）
全局仍为 1 个（scoped 收紧不外溢）
```

**机制**——`tools.restrict()`（core/tools/src/index.ts:162-170）开头就拒绝全局调用：

```ts
      throw new Error('tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead')
```

出处：`sources/deepseek-harness/packages/core/tools/src/index.ts:276-276`

两条安全属性：agent 作用域**只能减少**工具，不能凭空增加——否则子 agent 就能给自己授权父级没有的能力；空过滤器 `{}` 也直接抛错（「几乎总是配置物化成了空对象的 bug」）。

## 8 场景⑤ S5：guard 只能拒绝，不能放行

**考点** —— K5

**装配**——同 S1。

**驱动**——先挂一个「一律放行」的 pre-execute 监听，再挂 guard：

```ts
const offAllow = ctx.on('tools/pre-execute', async (_exec, next) => next())
const removeGuard = ctx.tools.guard(exec =>
  exec.name === 'word_count' ? '守卫禁止：word_count 在本场景不可用' : undefined,
)
const blocked = await callTool(ctx, 'word_count', { text: 'blocked by guard' })
assert(blocked.isError, 'guard 拒绝之后调用不应成功')
console.log(`guard 的拒绝原因：${preview(blocksToText(blocked.content))}`)
removeGuard()
const allowed = await callTool(ctx, 'word_count', { text: 'allowed again' })
assert(!allowed.isError, '移除 guard 后应当恢复')
console.log(`移除 guard 后恢复：${allowed.content}`)
offAllow()
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:167-178`（锚点 [K5] 在 :162）

**实测**：

```text
=== S5 单调守卫：只能拒绝，不能放行 ===
guard 的拒绝原因：Error: 守卫禁止：word_count 在本场景不可用
移除 guard 后恢复：2 词 / 13 字符
```

**机制**——`ctx.tools.guard()` 在**所有** pre-execute 监听之后运行，且**没有 allow 返回值**：只能返回拒绝理由或 `undefined`。如果守卫也能放行，监听顺序就变成了权限来源，而顺序是配置细节，不该承担安全责任。`guard()` 返回精确的解除函数，调用即恢复。

## 9 场景⑥ S6：tools/change 没有 payload

**考点** —— K6

**装配**——`tool-shelf` 行（四个工具，注册顺序刻意非字典序）。

**驱动**——装观察器，然后走三遍：启用、禁用、按 agent 收紧可见性：

```ts
const trace = traceTools(ctx)
await setRow(ctx, 'tool-shelf', true)
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:185-186`

```ts
trace.changes.length = 0
await setRow(ctx, 'tool-shelf', false)
const unregistered = [...new Set(trace.changes.flatMap(change => change.removed))]
assert(unregistered.length === 4, `禁用 tool-shelf 只观察到 ${unregistered.length} 个消失`)
assert(trace.changes.every(change => change.added.length === 0), '注销不应报告新增')
console.log(`禁用 tool-shelf → ${trace.changes.length} 次 change，逐个消失：${unregistered.join(', ')}`)
await setRow(ctx, 'tool-shelf', true)
trace.changes.length = 0
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:192-199`

```ts
// 可见性变化：restrict 只改该 agent 的视图，全局集合不动，但 tools/change 照样触发。
const visibility = await ctx.agents.create({
  sessionId: SessionId(`pipeline-visibility-${Date.now().toString(36)}`),
  meta: { cwd: process.cwd() },
  setup: agentCtx => { agentCtx.tools.restrict({ allow: ['note_read'] }) },
})
assert(trace.changes.length >= 1, 'restrict 没有触发 tools/change')
assert(trace.changes.every(change => change.added.length === 0 && change.removed.length === 0),
  'restrict 不该改变全局可见集合')
console.log(`agent 收紧可见性 → ${trace.changes.length} 次 change，全局差值全空（scoped 变化看不见）`)
console.log(`该 agent 可见：${ctx.tools.getAll(visibility.agent).map(schema => schema.name).join(', ')}`)
await visibility.dispose()
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:200-211`

**实测**：

```text
=== S6 tools/change：注册、注销、可见性都触发 ===
启用 tool-shelf → 4 次 change，每次新增一个：note_write, probe_zeta, note_read, probe_alpha
   …（略）
agent 收紧可见性 → 1 次 change，全局差值全空（scoped 变化看不见）
该 agent 可见：note_read
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 25–30 行）

**机制**——`ToolsService` 把注册表变化挂在 `ScopedLayers` 的变更回调上（core/tools/src/index.ts:120-122）：

```ts
  private readonly notifyChange = (): void => { this.ctx.emit('tools/change') }
  private readonly layers = new ScopedLayers(scope => new ToolLayer(scope), this.notifyChange)
```

出处：`sources/deepseek-harness/packages/core/tools/src/index.ts:121-122`

它只知道「有变化」，不知道「什么变了」。四条可验证的事实：

- **一次 `register` 一条事件**：四个工具产生四次 change，`added` 逐个出现；注销是逆序（effect 逆序回收）。
- **可见性变化也算变化**：`restrict` 只改该 agent 的视图，全局集合一个名字都没动，事件照发（源码注释列的三种来源：registered / unregistered / scoped restriction changed）。
- **观察者要自己 diff**：想拿「新增/消失」只有一条路——在回调里对比注册表快照。
- **不按 scope 过滤**：`tools/change` 是 unfiltered 通知，scoped 监听器会收到每个 scope 的变化。

> **版本差异记录**：0.3.0-rc.2 的声明是 `'tools/change'(): void`，实测实参个数恒为 `0`——本示例把「没有 payload」本身写成断言（`argc === 0`）。

## 10 场景⑦ S7：一次调用的两个观察点

**考点** —— K7

**装配**——同 S1。

**驱动**——用 `tools/post-execute` 造出两个观察点的差异，再用 guard 拒绝一次调用，看两个事件各自是否触发：

```ts
const offPost7 = ctx.on('tools/post-execute', async (exec, result, next) => {
  if (exec.name !== 'word_count') return next()
  return { kind: 'accept', content: [...result.content, { type: 'text', text: '（S7 在 post-execute 追注）' }] }
})
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:222-225`

```ts
const dispatchesBefore = trace2.dispatches.length
const resultsBefore = trace2.results.length
const removeGuard7 = ctx.tools.guard(() => '本场景规定：word_count 一律拒绝')
const refused = await callTool(ctx, 'word_count', { text: 'denied' })
removeGuard7()
const refusedResult = trace2.results.at(-1)
assert(refused.isError && refusedResult !== undefined && refusedResult.isError, 'guard 拒绝没有产生失败结果')
assert(trace2.dispatches.length === dispatchesBefore, '被拒绝的调用不应进入 tools/execute')
console.log(`被 guard 拒绝的调用：tools/execute 增量 ${trace2.dispatches.length - dispatchesBefore} 次，tools/result 增量 ${trace2.results.length - resultsBefore} 次（isError=${refusedResult.isError}，error.code=${String(refusedResult.errorCode)}）`)
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:240-248`

**实测**：

```text
=== S7 tools/execute 与 tools/result：同一次调用的两个观察点 ===
tools/execute：name=word_count token=symbol 参数键=[text] 参数已冻结=true 入口 exec 已冻结=false
   …（略）
  post-execute 之后看到：3 词 / 13 字符 （S7 在 post-execute 追注）（比上一行多出追注）
被 guard 拒绝的调用：tools/execute 增量 0 次，tools/result 增量 1 次（isError=true，error.code=undefined）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 32–37 行）

**机制**——`tools/execute` 是 waterfall，`next()` 里跑工具体（超时、重试、指标都挂这里）；`tools/result` 是 emit，在 `tools/post-execute` 与最终物化之后触发。payload 实测形状（0.3.0-rc.2，`pnpm test` 里逐条断言）：

| 观察点 | 字段 | 实测值 / 语义 |
|---|---|---|
| `tools/execute` | `exec.arguments` | 已解析、已深冻结：`{ text: 'one two three' }` |
| | `exec.token` | `symbol`（`ToolExecutionToken`，不可伪造）；root 调用 `rootCallId === callId` |
| | `exec.signal` | 调用方信号；wrapper 只能替换、不能移除（`fuseToolSignals` 会重新融合） |
| | `exec.agent` | 未传 agent 时字段缺省（`hasAgent === false`） |
| | `next()` 的返回 | 工具体刚结算、`post-execute` 之前的派发结果 |
| `tools/result` | `exec` / `result` | 两者都已 `Object.isFrozen()` |
| | `result.value` / `content` | 成功时规范值 `{ words: 3, chars: 13 }`；`content` 是最终模型可见内容 |
| | `result.error` | 失败时 `{ message, info? }`；被 pre-execute/guard 拒绝时整块 `info` 缺省 |
| | 观察者异常 | 被吞掉并记一条 `logger.warn`，不影响调用结果 |

两条最容易踩的结论：**`tools/execute` 在 `post-execute` 之内层**——同一结果两个观察点看到的文字不同，想看「模型最终看到什么」只能看 `tools/result`；**被拒绝的调用不进 `tools/execute`，但一定有 `tools/result`**——拒绝在派发之前就定了，waterfall 没有机会运行，而失败结果仍会发出，审计与 UI 都有闭环。

## 11 场景⑧ S8：presentation 是纯投影

**考点** —— K8

**装配**——`tool-shelf` 行；`note_write` 声明 diff 卡片，`note_read` 声明 generic，`probe_alpha` 什么都不声明。

**驱动**——直接调工具定义上的两个回调（UI 在实时流与会话回放两条路上各调一次）：

```ts
const notePath = resolve(HOME, 'notes/presentation.txt')
const written = await callTool(ctx, 'note_write', { path: notePath, text: 'presentation 是纯函数' })
assert(!written.isError, `note_write 失败：${written.content}`)
const writeDef = ctx.tools.get('note_write')
const readDef = ctx.tools.get('note_read')
const probeDef = ctx.tools.get('probe_alpha')
assert(writeDef !== undefined && readDef !== undefined && probeDef !== undefined, 'tool-shelf 的工具没注册上')
const writeArgs = { path: notePath, text: 'presentation 是纯函数' }
// presentCall / presentResult 是纯函数：只依赖参数与结果，实时与回放都走同一条路。
const writeCall = writeDef.presentCall?.(writeArgs)
const writeDone = writeDef.presentResult?.(writeArgs, { content: [{ type: 'text', text: written.content }], isError: false })
const readCall = readDef.presentCall?.({ path: notePath })
const probeCall = probeDef.presentCall?.({ label: 'alpha' })
assert(writeCall?.card === 'diff' && writeDone?.card === 'diff', 'note_write 应声明 diff 卡片')
assert(readCall?.card === 'generic' && readCall.kind === 'read', 'note_read 应声明 generic 卡片 + kind=read')
assert(probeCall === undefined, 'probe_alpha 没声明呈现，应回落到默认卡片')
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:257-272`

**实测**：

```text
=== S8 presentation：diff / generic / 默认回落 ===
note_write.presentCall   → card=diff title=Write <demo>/.dsh-home/notes/presentation.txt diffs=1 locations=1
   …（略）
probe_alpha.presentCall   → undefined（未声明 → UI 用默认卡片）
写出的文件：.dsh-home/notes/presentation.txt（17 字符）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 39–44 行）

**机制**——两条回调返回 `presentation.ts` 里 `card` 标记的联合类型，**只影响显示**，不影响模型可见内容（那是 `output.render` 与 `tools/post-execute` 的事）。四条契约（源码注释里写死、本示例逐条断言）：

- **纯函数**：只依赖 `args`（与 `result`），不读文件、不查会话；同参数两次调用必须深相等。
- **不抛异常**：`defineTool` 对参数做软校验，不匹配就回落 `undefined`，而不是把回放炸掉。
- **省略即回落**：没声明呈现的工具，两个回调都是 `undefined`，UI 用「名字 + 原始参数」的默认卡片。
- **完成态要自己声明**：`note_write` 的 `presentResult` 仍返回 diff；否则 UI 会拿原始结果文本盖掉调用态的 diff 卡片。

## 12 场景⑨ S9：toolOrder 是装配配置，不是注册顺序

**考点** —— K9

**装配**——`tool-shelf` 行；`toolOrder` 不在 tools 包里，是 `@deepseek-ai/dsh-system-prompt` 的配置项。

**驱动**——先读默认顺序，改 `system-prompt` 行的 config，再试一个未注册的名字，最后复位：

```ts
const defaultOrder = (await ctx.systemPrompt.assemble()).tools.map(tool => tool.name)
assert(JSON.stringify(defaultOrder) !== JSON.stringify(registrationOrder), '默认顺序不该等于注册顺序')
assert(JSON.stringify(defaultOrder) === JSON.stringify([...defaultOrder].sort()), '未配置 toolOrder 时应是字典序')
console.log(`未配置 toolOrder → ${defaultOrder.join(' → ')}（字典序）`)
const systemPromptRow = rowOf(ctx, 'system-prompt')
await systemPromptRow.update({ config: { toolOrder: ['probe_zeta', TOOL_ORDER_REST, 'note_write'] } })
await ctx.loader.await()
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:318-324`

```ts
await systemPromptRow.update({ config: { toolOrder: ['probe_zeta', TOOL_ORDER_REST, 'ghost'] } })
await ctx.loader.await()
const rejected = await ctx.systemPrompt.assemble().then(() => undefined, (error: unknown) => error)
assert(rejected instanceof Error && rejected.message.includes('toolOrder lists unregistered tool'), '未注册的 toolOrder 名字没有让装配失败')
console.log(`toolOrder 写了未注册的 ghost → 装配失败：${preview(rejected.message)}`)
await systemPromptRow.update({ config: {} })
await ctx.loader.await()
const restoredOrder = (await ctx.systemPrompt.assemble()).tools.map(tool => tool.name)
assert(JSON.stringify(restoredOrder) === JSON.stringify(defaultOrder), '复位后应回到字典序')
console.log(`复位 toolOrder → ${restoredOrder.join(' → ')}（回到字典序）`)
```

出处：`examples/D02-dsh-tool-pipeline-demo/src/index.ts:333-342`

**实测**：

```text
=== S9 toolOrder：顺序由配置决定，不等于注册顺序 ===
注册顺序（tool-shelf 里 register 的先后）：note_write → probe_zeta → note_read → probe_alpha
   …（略）
toolOrder 写了未注册的 ghost → 装配失败：toolOrder lists unregistered tool "ghost"; known tools: note_read, note_write, probe_alpha, probe_zeta
复位 toolOrder → note_read → note_write → probe_alpha → probe_zeta（回到字典序）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 46–51 行）

**机制**——`orderTools()`（core/system-prompt/src/index.ts:233）在 `assemble()` 里生效：

```ts
function orderTools(tools: ToolSchema[], toolOrder: string[] | undefined, knownNames: ReadonlySet<string>): ToolSchema[] {
```

出处：`sources/deepseek-harness/packages/core/system-prompt/src/index.ts:285-285`

四条规则：

- **未配置 = 字典序**（code-unit 比较，与机器 locale 无关），与注册顺序无关——tool-shelf 的注册顺序刻意写成非字典序来证明这一点。
- **配置后 = 列出项按位置、`<unlisted-tools>` 处按字典序插入其余项**。`<unlisted-tools>` 是保留名（`TOOL_ORDER_REST`），**必须出现且只能出现一次**，缺了在加载期就报 `must contain the "<unlisted-tools>" rest entry`。
- **未注册的名字 fail-loud**：装配期直接抛错并列出 `known tools`，不会静默丢掉。「已知」用的是 restriction 之前的名字集合（`knownNames`），所以被某个 scope 收紧掉的名字不算拼错。
- **改配置 = 重载链路**：`system-prompt` 改 config 会让依赖它的 `tools`、以及 `inject: ['tools']` 的 `tool-shelf` 依次重载，注册被重放、集合原样回来（S9 里断言过）。

## 13 运行

```bash
cd examples/D02-dsh-tool-pipeline-demo
pnpm install             # @deepseek-ai/* 依赖（含自动安装的 peer）
#
pnpm start               # Node：九场景全离线，末行 TOOL_PIPELINE_OK
pnpm run start:bun       # Bun：不挂 ptc/subprocess，无需任何补丁，输出逐行一致
#
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
pnpm test                # node --test：16 条断言
pnpm run test:bun        # bun test
```

根配置留空（`cordis.yml` 只有 `[]`），装配全部来自 [cordis.patch.yml](cordis.patch.yml)——第 2 节已列出追加的七行，这里不再重复。

示例把根目录替换成 `<demo>/`（`stable()`），输出与机器路径无关。 （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

两条测试命令跑的是同一份断言（[src/pipeline.test.ts](src/pipeline.test.ts)，16 条：`tools/change` 三条、`tools/execute` 两条、`tools/result` 两条、`presentation` 四条、`toolOrder` 五条）。每个用例自己 `boot()` 一棵最小树、结束一定 `dispose()`，断言失败即退出码非 0。

## 14 文件与验证

```text
D02-dsh-tool-pipeline-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 依赖与脚本（Node / Bun + 两条测试）、tsconfig 只做类型检查
├── .gitignore            # node_modules/ + .dsh-home/
├── cordis.yml            # []：根配置留空
├── cordis.patch.yml      # 十一行最小树 = 基础设施四行 + 追加七行（见第 2 节）
└── src/
    ├── index.ts          # S1～S9 主程序：boot() + 行开关
    ├── tools.ts          # 单次调用封装（batch → 一次调用的结果）
    ├── observers.ts      # 三个事件的观察器（S6 / S7 共用）
    ├── pipeline.test.ts  # 16 条断言
    └── plugins/          # word-count（最小工具插件）｜tool-shelf（四个工具 + 呈现声明）
```

验证即「运行」节的同一套命令，安装完即可离线跑通（不依赖环境变量、端口或外部服务）。`.dsh-home/` 是运行时目录（会话与 S8 写出的 note 文件都在里面），已被 `.gitignore` 挡住。

## 15 延伸阅读

工具注册表与执行管线的源码：[tools 包](../../sources/deepseek-harness/packages/core/tools/src/index.ts)（注册、`ToolExecution` 类型层级、三个工具事件）；执行前后策略与 guard 组见 [D14 篇](../D14-dsh-guardrail-demo/README.md)；上下文装配与 token 计量见 [D03 篇](../D03-dsh-context-demo/README.md)。

## 16 本篇不覆盖

- **模型驱动的工具选择**：本篇全程不经过模型，工具调用由场景代码直接发起；「模型自己决定调哪个工具、给出什么参数」不在演示范围（见 [D04 篇](../D04-dsh-llm-adapter-demo/README.md) 与 [D05 篇](../D05-dsh-agent-loop-demo/README.md)）。
- **批内并发与多工具编排**：`ctx.tools.execute()` 收的是一整批调用，但本篇每次只发一个；批内并行/串行语义、单个失败如何影响同批其它调用都没有演示。
- **pre/post-execute 的其它决定类型**：本篇只演示 `deny` 与 `accept`；`ask`（人类审批）与 `cancel` 见 [D08 篇](../D08-dsh-hitl-demo/README.md)。
- **完整 guard 组**：本篇只演示「只能拒绝」的 guard；guard 组的 timeout / repeat-reminder 等策略见 [D14 篇](../D14-dsh-guardrail-demo/README.md)。
- **presentation 的其它卡片**：只声明了 `diff` 与 `generic`，`terminal` / `search` / `read` / `web` 等卡片与真正的 UI 桥接层不在演示范围。
- **可见性的其它来源**：本篇的最小树不挂任何自带工具的插件（完整 dsh 装配的基础工具是 27 个，见 [D15 篇](../D15-dsh-chat-demo/README.md)），所以 restrict 的对比面只有本篇自写的工具。
- **工具调用的超时与重试**：本篇不设超时预算；超时协作式取消与 provider 重试见 [D20 篇](../D20-dsh-reliability-demo/README.md)。

## 17 小结

十二个知识点见 §0 清单。四个控制面分离是主线：注册 / 可见性 / 执行前 / 执行后，观察事件与呈现、排序各归其位。

上一篇：[D01 · dsh 的 boot() 装配示例](../D01-dsh-boot-demo/README.md) ｜ 下一篇：[D03 · dsh 的上下文装配示例](../D03-dsh-context-demo/README.md)
