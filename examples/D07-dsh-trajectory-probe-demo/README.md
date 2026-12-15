# D07 · dsh 的 trajectory 探针示例

本示例把会话事件流折叠成可读的 trajectory：turn 大纲、逐事件明细、模型可见历史，以及 dispose 之后从盘上渲染。核心是一个纯函数 `foldTurns()` 加一个薄渲染壳 `renderTrajectory()`，数据只走 `ctx.sessionQuery`。`word_count` 工具与脚本化适配器都在 `cordis.patch.yml` 里声明，boot 后全程在位，代码里没有一处 `ctx.plugin()`。

为什么要探针：turn 大纲、工具行、token 用量这些代码路径，只有会话里真的跑过 turn 之后才有内容；播种空会话只能照出「不崩」，照不出折叠逻辑的 bug——比如「消息体有两种形状」的缺陷，会让所有 user 行渲染成空行都看不出来。探针的答案是用脚本化 LlmAdapter 离线播种**两个真实 turn**，再用同一套折叠/渲染代码处理，并对每个数字断言对账。

全部场景离线、不需要 key；版本面 `@deepseek-ai/*` 0.3.0-rc.2，Node 与 Bun 正文逐行一致（仅首行 runtime 标识与会话 id 不同）。

> **先跑起来**
>
> ```bash
> cd examples/D07-dsh-trajectory-probe-demo
> pnpm install
> pnpm start          # 打印一段完整的大纲折叠：32 行事件流 → turn 大纲表
> ```
>
> **学完你能** —— 用 foldTurns() 把事件流折叠成 turn 大纲，并说清 trajectory 与 session 日志的关系。
> **前置** —— D06（会话日志）；全程离线，不需要 key。

![D07 · trajectory 探针：事件流如何折叠成 turn 大纲](diagrams/trajectory-fold.svg)

交互版：[trajectory-fold.html](diagrams/trajectory-fold.html) · IR 源：[trajectory-fold.architecture.json](diagrams/trajectory-fold.architecture.json)

> **口径**：本篇不含上游源码行号引用，`src/*.ts` 引用按本目录实际文件。输出里的会话 id 由 `Date.now().toString(36)` 生成（`traj-probe-<base36>`），每次运行都不同；核对输出时把它归一化即可。

## 0 知识点清单

本篇 十二 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 脚本化适配器离线播种真实 turn：循环边界与工具执行全都真实发生，只是不经过网络与 key | 第 2 节 · `src/index.ts:54` |
| K2 | step 计数按 model 路由独立、跨 turn 续接：第二个 turn 从第 3 步开始 | 第 2 节 · `src/index.ts:68` |
| K3 | `foldTurns` 是纯函数：输入事件序列、输出 turn 列表，不碰 ctx、不做 I/O | 第 1 节 · `src/trajectory.ts:97` |
| K4 | 消息体两种形状：user/assistant 的负载在 `data` 本身，tool/result 在 `data.message` | 第 1 节 · `src/trajectory.ts:49` |
| K5 | `user/message` 不全是人话：runtime-context 等注入块要按 `source.kind` 过滤 | 第 1 节 · `src/trajectory.ts:58` |
| K6 | `turn/end` 的 reason 是结构化对象 `{ kind }`，直接 `String()` 会印出 `[object Object]` | 第 1 节 · `src/trajectory.ts:66` |
| K7 | 纯 tool-call 的 assistant 消息不能渲染成空行，要标成「→ word_count」 | 第 1 节 · `src/trajectory.ts:77` |
| K8 | usage 挂在 `assistant/message` 事件上，不是独立的 usage 事件 | 第 1 节 · `src/trajectory.ts:131` |
| K9 | 数据来源只有 `ctx.sessionQuery` 精确读面：渲染器不解析 JSONL 文件 | 第 4 节 · `src/trajectory.ts:187` |
| K10 | seq 有空洞是过滤而非缺失：`describeEvent` 返回 `undefined` 的记账事件不展开 | 第 4 节 · `src/trajectory.ts:154` |
| K11 | 从盘上渲染必须先 flush：dispose 不保证落盘完整，顺序是 flush → dispose → render | 第 6 节 · `src/index.ts:103` |
| K12 | 三种投影同源不同用：明细给运维、大纲给人、可见历史给模型 | 第 5 节 · `src/trajectory.ts:231` |

## 1 机制：折叠是纯函数，数据只有唯一读取面

**考点** —— K3、K4、K5、K6、K7、K8

三句话说完这个示例的结构：

- **折叠**：`foldTurns(events)` 输入事件序列、输出 turn 列表，不碰 ctx、不做 I/O——所以能单独断言（场景 ② 就是这么做的）。
- **渲染**：`renderTrajectory(ctx, id, opts)` 只负责排版：概览 + turn 大纲 + 逐事件明细（可选模型可见历史）。
- **数据来源**：只走 `ctx.sessionQuery.readSession()`——它做一次完整 replay 校验，读出来的序列就是被信任的那一份；`readTitle` / `readSurface` 同理（读取面与 live-preferred 回落见 [D06 篇](../D06-dsh-session-demo/README.md)）。渲染器不解析 JSONL 文件。

`foldTurns()` 的主干（`src/trajectory.ts`，`// …` 为省略；每个 case 都是一路累加）：

```ts
export function foldTurns(events: readonly SessionEvent[]): Turn[] {
  const turns: Turn[] = []
  let current: { number: number; startSeq: number; prompt: string; steps: number; toolCalls: number; inputTokens: number; outputTokens: number } | undefined
  let endSeq: number | undefined
  let reason: string | undefined
  const close = () => {
    if (current === undefined) return
    turns.push({ ...current, endSeq, reason })
    current = undefined
    endSeq = undefined
    reason = undefined
  }
  for (const event of events) {
    const data = (event as { data?: Record<string, unknown> }).data ?? {}
    switch (event.type) {
      case 'turn/start':
        close()
        current = { number: Number(data.turn), startSeq: event.seq, prompt: '', steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 }
        break
      case 'user/message':
        // 只取 turn 里第一条人类消息，否则后续插话会盖掉开头那句。
        if (current !== undefined && current.prompt === '' && isHumanMessage(data)) {
          current.prompt = textOf(messageOf(data)?.content)
        }
        break
      case 'step/start':
        if (current !== undefined) current.steps += 1
        break
      case 'tool/call':
        if (current !== undefined) current.toolCalls += 1
        break
      case 'assistant/message': {
        // [K8] usage 挂在 assistant/message 事件上（不是独立的 usage 事件）：
        // 折叠器从 data.usage 累加，脚本适配器的 usage chunk 是它的唯一来源。
        const usage = (data as { usage?: { inputTokens?: number; outputTokens?: number } }).usage
        if (current !== undefined && usage !== undefined) {
          current.inputTokens += usage.inputTokens ?? 0
          current.outputTokens += usage.outputTokens ?? 0
        }
        break
      }
      case 'turn/end':
        endSeq = event.seq
        reason = reasonOf(data.reason)
        close()
        break
      default:
        break
    }
  }
  close()
  return turns
}
```

出处：`examples/D07-dsh-trajectory-probe-demo/src/trajectory.ts:99-151`（锚点 [K3] 在 :97）

三个只有真 turn 才照得出的边界，全部固化在代码里：

- **消息体两种形状**：`user/message` / `assistant/message` 的负载在 `data` 本身；`tool/result` 的负载在 `data.message`（它记录的是一条 tool 消息）。`messageOf()` 两种都认。
- **user/message 不全是人话**：runtime-context 等注入块也是 `user/message`，按 `source.kind === 'user'`（或缺席）过滤，否则大纲提示词会被注入块污染。提示词只取 turn 内第一条人类消息：steer 插话、注入块都不该盖掉开头那句，`current.prompt === ''` 守卫与 `isHumanMessage()` 过滤缺一不可。
- **纯 tool-call 的 assistant 消息**：只取 text 会渲染成空行，`describeAssistantContent()` 把工具名标成 `→ word_count`。

另一处容易读错的事件形状：`turn/end` 的 reason 是结构化对象 `{ kind: 'completed' }`，直接 `String(reason)` 会印出 `[object Object]`，`reasonOf()` 取 kind（usage 的形状见上面代码块内的注释）。

## 2 场景①：播种两个 turn

**考点** —— K1、K2

**装配**——两行自写插件，声明在 patch 清单里（其余十四行基础设施见第 7 节的清单表）：

```yaml
    # 自写插件也走声明式：工具与脚本化适配器全程在位，随整树 dispose 回收。
    - id: word-count
      name: ./src/plugins/word-count.ts

    - id: scripted-adapter
      name: ./src/plugins/scripted-adapter.ts
```

出处：`examples/D07-dsh-trajectory-probe-demo/cordis.patch.yml:72-77`

`scripted-adapter` 的 apply 里一句 `ctx.llm.registerAdapter(['lab-scripted'], new ScriptedAdapter())` 把剧本路由挂上；`registerAdapter()` 内部走 `ctx.effect`，fiber 销毁时路由自动回收。模型侧不挂真实 provider。

**驱动**——同一个 model 路由（`provider: 'lab-scripted'`）连播两个 turn：

```ts
const sessionId = SessionId(`traj-probe-${Date.now().toString(36)}`)
const handle = await ctx.agents.create({
  sessionId,
  meta: { cwd: process.cwd() },
  agentOptions: { provider: 'lab-scripted', model: 'probe' },
})
const agent = handle.agent
// turn 1：脚本第 1 步调 word_count，第 2 步给回答。
agent.followup(userMsg('统计一下这段文本的词数'))
await agent.whenIdle()
// turn 2：脚本第 3 步直接给回答（同一个 model 路由，step 计数续接）。
// [K2] step 计数按 model 路由独立、跨 turn 续接：同一个 model 路由共用一份计数，
// 所以第二个 turn 从第 3 步开始——脚本按 step 数分支时要把这一点算进去。
agent.followup(userMsg('再用一句话总结'))
await agent.whenIdle()
console.log(`会话 ${sessionId} 播种完成，status=${agent.status}`)
```

出处：`examples/D07-dsh-trajectory-probe-demo/src/index.ts:57-72`（锚点 [K1] 在 :54）

**实测**：

```text
=== S1 脚本化播种两个 turn ===
会话 traj-probe-mx1f3ifz 播种完成，status=idle
```

**机制**——脚本按 **step 序号**决定行为：第 1 步产出 `word_count` 工具调用，第 2、3 步给回答。step 计数跨 turn 续接（细节见代码注释），本例 turn2 恰好落在「直接给文本」那一支。

token 预算也来自脚本：step1 `1200/24`、step2 `1500/18`、step3 `1500/18`，合计 **4200 in / 60 out**；场景 ② 断言渲染出的数字必须与它分毫不差。

## 3 场景②：foldTurns 折叠对账

**考点** —— K3

**装配**——沿用场景①的同一棵装配（两行自写插件 + 脚本化适配器）与同一个 session；这一场不新起树，只换读取面。

**驱动**——从读取面取快照、折叠、逐项断言（断言失败即抛错，整个示例失败）：

```ts
const snapshot = await ctx.sessionQuery.readSession(sessionId)
const turns = foldTurns(snapshot.events)
assert(turns.length === 2, '应当恰好两个 turn')
const [first, second] = turns
assert(first !== undefined && second !== undefined, 'turn 解构失败')
assert(first.steps === 2 && first.toolCalls === 1, 'turn 1 应当是 2 步 1 工具')
assert(second.steps === 1 && second.toolCalls === 0, 'turn 2 应当是 1 步 0 工具')
assert(first.reason === 'completed' && second.reason === 'completed', '两个 turn 都应当 completed')
assert(first.prompt === '统计一下这段文本的词数' && second.prompt === '再用一句话总结', '提示词应当取每个 turn 的首条人类消息')
// 脚本的 usage：step1 1200/24，step2 1500/18，step3 1500/18。
const totalIn = turns.reduce((sum, turn) => sum + turn.inputTokens, 0)
const totalOut = turns.reduce((sum, turn) => sum + turn.outputTokens, 0)
console.log(`turn 1：${first.steps} 步 / ${first.toolCalls} 工具 / ${first.inputTokens} in ${first.outputTokens} out`)
console.log(`turn 2：${second.steps} 步 / ${second.toolCalls} 工具 / ${second.inputTokens} in ${second.outputTokens} out`)
console.log(`合计：${totalIn} in / ${totalOut} out（脚本预算 4200 / 60）`)
assert(totalIn === 4200 && totalOut === 60, 'token 合计应当等于脚本产出的 usage 之和')
```

出处：`examples/D07-dsh-trajectory-probe-demo/src/index.ts:76-91`

（折叠器本体与锚点 [K3] 见 [第 1 节](#1-机制折叠是纯函数数据只有唯一读取面) 的 `src/trajectory.ts:99-151`）

**实测**：

```text
=== S2 foldTurns 折叠对账 ===
turn 1：2 步 / 1 工具 / 2700 in 42 out
turn 2：1 步 / 0 工具 / 1500 in 18 out
合计：4200 in / 60 out（脚本预算 4200 / 60）
```

**机制**——断言就是这里的演示：`foldTurns` 是纯函数，所以 turn 数、每 turn 的步数与工具数、结局、提示词、token 合计都能直接对账，不需要看渲染文本「像不像」。

探针与真实 provider 验证分工明确：脚本化适配器钉住的是**循环与渲染的机制**（事件形状、折叠逻辑、可见历史对账），真实 provider 验证（网络、序列化、provider 专有字段）是 [D04 篇](../D04-dsh-llm-adapter-demo/README.md) 的主题。

## 4 场景③：渲染 trajectory

**考点** —— K9、K10

**装配**——沿用场景①的同一棵装配（两行自写插件 + 脚本化适配器）与同一个 session；这一场只是换渲染入口，不新起树。

**驱动**——默认渲染：概览 + turn 大纲 + 逐事件明细：

```ts
await renderTrajectory(ctx, String(sessionId))
```

出处：`examples/D07-dsh-trajectory-probe-demo/src/index.ts:95`

（渲染器的读取面锚点 [K9] 在 `src/trajectory.ts:187`，事件过滤锚点 [K10] 在 `src/trajectory.ts:154`）

**实测**：

```text
=== S3 trajectory 渲染 ===
trajectory traj-probe-mx1f3ifz
   …（略）
    23  step 1 结束
    24  turn 2 结束 (completed)
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 11–42 行）

**机制**——同一份日志被投影成三层：概览、turn 大纲、事件明细。两个细节写在渲染器里：

- **seq 有空洞**（明细里 `1→3→5→9…`）：被跳过的是 `request/header`、`assistant/attempt` 等记账事件，`describeEvent()` 对它们返回 `undefined`——渲染过滤不等于日志缺失，原始事件一条不少。
- **纯文本、无 ANSI 颜色与耗时列**：时间戳每次运行都不同，会污染双运行时对比；刻意不打印。

规模感：同一份日志 **25 条事件 → 大纲 2 行 → 可见历史 7 个节点**——三种投影不是互相替代，而是同一事实的不同粒度。

## 5 场景④：模型可见历史

**考点** —— K12

**装配**——同一棵装配、同一个 session；这一场只改渲染选项，让输出走模型可见历史而不是事件流。

**驱动**——换 `readSurface` 的数据源，跳过事件明细：

```ts
await renderTrajectory(ctx, String(sessionId), { events: false, surface: true })
```

出处：`examples/D07-dsh-trajectory-probe-demo/src/index.ts:99`

（模型可见历史那一段的锚点 [K12] 在 `src/trajectory.ts:231`）

**实测**：

```text
=== S4 模型可见历史 ===
trajectory traj-probe-mx1f3ifz
   …（略）
  user/message       再用一句话总结
  assistant/message  这是续跑后的补充回答。
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 44–65 行）

**机制**——`readSurface` 给的是**模型实际看到的那份**（系统提示词 + 消息序列，已按 provider 语义折叠）；它与事件明细的差别正是「日志里有什么」与「模型收到什么」的差别。

「模型可见历史」这个词要拆成三层读，它不是三份数据：

| 层 | 是什么 | 本场景的规模 |
|---|---|---|
| 日志（log） | append-only 事件流，唯一事实来源，含全部记账事件 | 25 条 |
| 模型可见历史（surface） | 日志按 `surfaceOp` 折叠后的模型可见消息序列，只有 `system/message`、`user/message`、`assistant/message`、`tool/result` 四类能进 | 7 个节点 |
| 渲染视图（view） | 把可见历史逐节点打印出来，不产生新数据 | 7 行 |

与上面的 turn 大纲对照着看，三处容易混：

- **可见历史不等于「过滤掉非消息事件」**。压缩与裁剪会追加带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的事件，顶替被遮蔽的节点位置；所以可见历史按 **model-history 顺序**排列，节点 seq 不一定单调，被遮蔽的原始事件在视图里完全不出现。
- **可见历史不等于聊天记录**。被 `replace` 的消息仍在日志里，回看历史时人应该看到它们；上游为此另给了 `isAppendSurfaceEvent()` 作 transcript 的素材。可见历史只服务「下一次请求」。
- **`tool/call` 不是可见历史节点**。日志里它是独立事件（seq 10），可见历史里它作为 `tool-call` 内容块嵌在 `assistant/message` 中——所以视图第 3 行是 `assistant/message  → word_count`，而不是一行 `tool/call`。同一份事实在两种投影里的形状不同，这正是要多看一眼的地方。

判断某个事件进不进可见历史，只有一条规则：类型属于四类消息事件、且带有 `surfaceOp`。`turn/start`、`step/*`、`request/*` 是运行时记账，天然不进；`assistant/attempt`（失败的模型尝试）也只留在日志里，不产生模型历史。可运行的对照在 [D06 篇](../D06-dsh-session-demo/README.md) 的 S5 与 [D03 篇](../D03-dsh-context-demo/README.md) 的 S6。

## 6 场景⑤：从盘上渲染

**考点** —— K11

**装配**——同一棵装配、同一个 session；这一场先让 agent 退场，把语料落到盘上，再从持久化语料回读。

**驱动**——先 flush 再 dispose，然后照常渲染（此时 live agent 已不存在）：

```ts
await ctx.sessions.flush(agent.session)
await handle.dispose()
// readSession 走 live-preferred：live 不在时回落到持久化语料，渲染照常。
await renderTrajectory(ctx, String(sessionId), { events: false })
const after = await ctx.sessionQuery.readSession(sessionId)
assert(after.events.length >= snapshot.events.length, '盘上读回的事件不应少于 live 快照')
console.log(`\n盘上读回 ${after.events.length} 条事件（live 快照 ${snapshot.events.length} 条），渲染不依赖 live agent`)
```

出处：`examples/D07-dsh-trajectory-probe-demo/src/index.ts:104-110`（锚点 [K11] 在 :103）

**实测**：

```text
=== S5 从盘上渲染（live agent 已销毁）===
trajectory traj-probe-mx1f3ifz
   …（略）
   2    18→24     1     0  completed   再用一句话总结
盘上读回 25 条事件（live 快照 25 条），渲染不依赖 live agent
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 67–81 行）

**机制**——`readSession` 是 live-preferred：live 会话在就用 live 的，不在就回落到持久化语料，渲染代码一行不用改。但**从盘上渲染前必须先 flush**——dispose 不保证落盘完整，所以顺序是 `sessions.flush()` → `handle.dispose()` → `renderTrajectory()`。断言 `after.events.length >= snapshot.events.length` 守住这个前提。

## 7 运行

```bash
cd examples/D07-dsh-trajectory-probe-demo
pnpm install             # @deepseek-ai/* 依赖（含自动安装的 peer）
#
pnpm start               # Node：五场景全离线，末行 TRAJ_PROBE_OK
pnpm run start:bun       # Bun：不挂 ptc/subprocess，无需任何补丁，正文逐行一致
#
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
```

`pnpm start` 直接跑 `src/index.ts`：入口是官方 `boot()`，读 `cordis.yml`（留空 `[]`）与 patch 清单建起整棵服务树。patch 清单的十六行如下（全文见 [cordis.patch.yml](cordis.patch.yml)）：

| # | 行 id | 作用 |
|---|---|---|
| 1 | `timer` | 计时服务（`@cordisjs/timer` 同族） |
| 2 | `system-prompt` | 系统提示词组装 |
| 3 | `tools` | 工具注册表 |
| 4 | `tool-registry-native` | 原生工具执行器（`tools.execute` 的必要条件） |
| 5 | `session` | 会话服务 |
| 6 | `session-projection` | 投影注册表 |
| 7 | `agent` | agent 服务 |
| 8 | `llm` | 模型路由与运行时 |
| 9 | `agent-loop` | turn / step 循环 |
| 10 | `session-log-deepseek` | 会话日志的官方 v4 编解码 |
| 11 | `deepseek-llm-api-extensions` | 上一行的依赖，缺它 `session-log-deepseek` 永远 pending |
| 12 | `session-persistence-jsonl` | 每会话一份 JSONL（`compression: none` 是刻意的：要肉眼可读的落盘文件） |
| 13 | `session-query-sqlite` | 读取面 `ctx.sessionQuery`（`:memory:` + `openAt: never`：不落索引文件，精确读照常） |
| 14 | `session-title` | 标题投影的规则回退（本示例不挂 LLM 标题） |
| 15 | `word-count` | 自写工具插件（与 [D02 篇](../D02-dsh-tool-pipeline-demo/README.md) 的同名文件逐字相同） |
| 16 | `scripted-adapter` | 脚本化适配器：按 `options.model` 分支——`hang` 挂起等取消，其余走按 step 计数的剧本（本篇用 `probe`） |

九行底座 + 五行会话设施 + 两行自写插件 = 16 行，与 [D06 篇](../D06-dsh-session-demo/README.md) 的最小树相比只少一行（D06 多挂 `memory-telemetry`）。

跑第一遍会用空的 `.dsh-home`，之后复用同一目录——会话 id 每次不同，其余逐行一致。 （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

## 8 文件与验证

```text
D07-dsh-trajectory-probe-demo/
├── package.json          # 依赖与脚本（Node / Bun 双运行时）
├── pnpm-workspace.yaml   # pnpm 11 设置：allowBuilds / minimumReleaseAge，不声明 packages
├── tsconfig.json         # 只做类型检查，不产出 JS
├── .gitignore            # node_modules/ + .dsh-home/
├── cordis.yml            # []：根配置留空
├── cordis.patch.yml      # 十六行最小树（清单见第 7 节）
├── src/
│   ├── index.ts          # 五场景主程序：boot() + 播种 + 对账 + 渲染
│   ├── trajectory.ts     # foldTurns + renderTrajectory（纯文本）
│   └── plugins/
│       ├── word-count.ts       # 最小工具插件（与 D02 同名文件同源）
│       └── scripted-adapter.ts # 脚本化适配器（两条路由版，见下）
└── diagrams/             # 折叠示意图，含 SVG / 交互 HTML / IR
```

两个插件不是「随便拷贝」的关系，引用时注意版本：

- `word-count.ts` 与 [D02 篇](../D02-dsh-tool-pipeline-demo/README.md) 的同名文件**同源**：两版只差 D02 额外的知识点锚点注释（`// [K1] …`）；
- `scripted-adapter.ts` 只有两条路径（`options.model === 'hang'` 挂起等取消；其余按 step 计数走剧本），本篇用 `model: 'probe'` 走后者；[D05 篇](../D05-dsh-agent-loop-demo/README.md) 的同名文件多一条 `fail` 路由，两者不可互相当作「同一份」。

一个类型层面的坑：`ctx.sessionQuery` 的类型增补（`import type {} from '@deepseek-ai/dsh-session-query-sqlite'`）必须出现在**渲染器文件**（`src/trajectory.ts`）顶部，否则 typecheck 报 TS2339——augmentation 只在引入它的文件里生效。

验证：`pnpm start` 打印 S1～S5 五段、末行 `TRAJ_PROBE_OK`，与第 2～6 节实测逐行一致（会话 id 除外）；`pnpm run start:bun` 除首行 runtime 标识与会话 id 外逐行相同；`pnpm run typecheck` 无输出、退出码 0。

前置条件：Node 22.18 以上（本文用 26.13.1 验证）或 Bun 1.4.5 以上，pnpm 安装依赖。cordis fork 的 `.ts` 由 tsx 加载（`start:bun` 走 Bun 原生转译），没有构建步骤。

## 9 延伸阅读

会话日志的写入与恢复、格式迁移链与 telemetry 后端见 [D06 篇](../D06-dsh-session-demo/README.md)；脚本化适配器如何驱动真实 agent 循环见 [D05 篇](../D05-dsh-agent-loop-demo/README.md)。

## 10 本篇不覆盖

- **会话日志的写入与恢复**（append-only、JSONL、projection）：[D06 篇](../D06-dsh-session-demo/README.md)。
- **格式迁移链与 telemetry 后端**：D06 的新增场景；本篇只读事件流。
- **UI 侧的轨迹渲染**：本篇只输出折叠后的大纲，不涉及渲染层；实际 GUI 读 `packages/api/session-controller`。
- **session-stats 的计数口径**：[D16 篇](../D16-dsh-perf-metrics-demo/README.md)。

## 11 小结

探针的价值在于「钉在真实事件上」：`foldTurns` 是纯函数，turn 数 / 步数 / 工具数 / token 全部可断言对账（4200 in / 60 out 精确）；消息体双形状、人类消息过滤、tool-call 摘要这三个边界，只有真跑过 turn 才照得出。同一份日志的三种投影各司其职——明细给运维、大纲给人、可见历史给模型；渲染只走 `sessionQuery`，flush 过的会话在 dispose 之后照常从盘上渲染。

要把这套折叠推到「分布式、生产级」（多进程采集、独立检索、吞吐可对账），见第 12 节附录。

## 12 附录：分布式生产级轨迹插件的设计

> **口径** —— 本附录是设计推演，不新增可运行场景，也不引入新的源码锚点：K 表只钉 `src/*.ts` 里能搜到的位置，附录改用 P1～P12 编号。数字分三种身份——**⟨算⟩** 按式估算（式子写在同一段，可复核）、**⟨估⟩** 按字段宽度粗估（假设写在括号里，未经测量）、**⟨待测⟩** 待实测预算（按 [D16 篇](../D16-dsh-perf-metrics-demo/README.md) 的口径回填）。没有一条是实测值。

> **前提** —— 第 1 节的 `foldTurns()` 在这里不是要被扔掉的原型，而是整条生产管道的**差分测试基准（oracle）**。生产件只负责搬运与索引；折叠对不对，继续由它判。

### 12.1 十二原则与三条硬边界

先给全貌，后面各节按这张表展开：

| 编号 | 原则 | 落在 |
|---|---|---|
| P1 | 日志是权威，轨迹可丢弃可重建，**永不修正** | 12.1 / 12.7 |
| P2 | 会话所有权即分片键，按 `sessionId` 亲和 | 12.1 / 12.2 |
| P3 | 幂等键 `(session.id, header.version, seq)`：至少一次 + 幂等 = 有效一次 | 12.1 / 12.2 / 12.7 |
| P4 | 热路径只做 O(1) 入队，不折叠、不序列化、不 await | 12.2 / 12.6 |
| P5 | 有界队列 + 显式降级；观测系统不许阻塞 agent loop | 12.6 |
| P6 | 大载荷出表，行内只留 locator + digest + bytes | 12.3 |
| P7 | 四层存储：L0 日志 / L1 事件 / L2 物化 / L3 索引 | 12.3 |
| P8 | surface 在采集期算三态，查询期不重算 | 12.3 / 12.8 |
| P9 | 四条读路径各有索引，一律游标分页 | 12.4 |
| P10 | 推送尾部优先、增量流，不推全量 | 12.5 |
| P11 | 脱敏与版本判定在写入口做一次 | 12.7 |
| P12 | 用 `foldTurns` 与 `sessionStats` 做差分对账 | 12.7 |

其中 P1～P3 不可谈判，其余是可以按部署折中的设计选择：

| 编号 | 约束 | 依据 | 违反后的症状 |
|---|---|---|---|
| P1 | 会话日志是唯一权威，轨迹是**可丢弃、可重建**的派生数据 | `session` 是事件溯源日志；`sessionQuery.readSession()` 每次读取都做完整 replay 校验 | 采集端一旦「修正」数据，就与 `readSession()` 的校验结论分叉，回放永远对不上 |
| P2 | **会话所有权即分片键**：一个 `Session` 实例只活在一个进程里，采集端按 `sessionId` 亲和 | `ctx.sessions` 是进程内注册表；持久化是「每后端实例单写者」（重复写打开报 `SessionAlreadyOwnedError`） | 两个 collector 消费同一会话 → 双写、乱序、水位互相覆盖 |
| P3 | 幂等键是 `(session.id, header.version, seq)`，语义是**至少一次 + 幂等 = 有效一次** | 官方遥测的去重口径就是这三元组（wire 上叫 `session.format_version`） | 重投递把同一事件记两遍，turn 数与 token 合计翻倍却查不出原因 |

DSH 里没有「跨进程会话」，只有「一个进程持有会话 + 一份可回放的日志」。所以分布式轨迹不是把会话切开，而是**跟着所有权走、按日志补课**。

### 12.2 采集：两种拓扑，一条热路径

先选拓扑，这是部署决定，不是实现细节：

| 拓扑 | 采集源 | 拿得到什么 | 代价 |
|---|---|---|---|
| 同进程 sidecar | `session/event` 直采；另可订阅 `tools/result` | 只有 live 才有的东西：**策略处理后的最终工具值**（官方检查器就是把 `tools/result` 存在内存里，它根本不进会话日志）、尚未 flush 的尾部、精确入队时刻 | 与 agent 争 CPU；进程崩则断流（靠水位补） |
| 独立进程 follow | `sessionPersistence.open(id, 'read')` 分页读 | 只有已落盘事件 | 延迟受 flush 节奏；`tools/result` 的最终值拿不回来（官方已声明冷读、恢复、fork 都不继承该值） |

生产部署两个都开：sidecar 管热数据，follow 管补齐与重建。两条路径共用 P3 的幂等键，所以同时开不会写重。

**热路径只做四件事**，且必须同步完成：读 `event.type` / `event.seq` / `event.data`（不深拷贝、不 `JSON.stringify`）；写进有界 ring；累加批字节；到阈值就 `queueMicrotask` 唤醒刷写协程。处理器**绝不抛出**——采集失败不能把 agent loop 带下水，官方遥测的同步处理器就是这么隔离的。

```ts
export const inject = ['sessions', 'sessionPersistence']

export function apply(ctx: Context, config: Config) {
  const outbox = createBoundedOutbox(config.queueCapacity)   // 有界 ring + 字节水位

  ctx.on('session/event', (session, event) => {
    // [P4] 热路径 O(1)：不 await、不折叠、不序列化整棵树。
    // event 提交时已被深冻结，直接引用即可；只带 id 与 version，别把 Session 带进队列。
    outbox.offer({ sessionId: session.id, version: session.header.version, event })
    // 屏障只在轮次边界要：整体 flush 的代价不能平摊到每个事件上。
    // 已挂 session-checkpoint-policy 时它会按 step 边界刷写，这里就不必再加。
    if (event.type === 'turn/end') void ctx.sessions.flush(session)
  }, { global: true })

  void pump(outbox, config, ctx)   // 单刷写协程：批量落段 → 确认 → 推进水位
}
```

包名是占位：仓库里没有 `dsh-trajectory-*`，自研请放自己的 scope，不要占用 `@deepseek-ai`。

部署侧只暴露这些旋钮（全部显式 Config，不设「合理默认值」）：

```yaml
- id: trajectory-collector
  name: '@deepseek-ai/dsh-trajectory-collector'
  config:
    queueCapacity: 20000         # 有界；溢出走降级表，不阻塞
    batchMaxEvents: 1000
    batchMaxBytes: 1048576       # 1 MiB
    batchIntervalMs: 200
    spillThresholdBytes: 32768   # 超过即出表，行内只留 locator
    ackPolicy: segment-visible   # 段落盘且索引可见后才提交水位
```

**水位与补齐**是 P2/P3 的落地。官方遥测的 handoff 游标是进程内 `WeakMap<Session, seq>`，够用于上报，不够用于重启接续。生产件必须把**已确认水位**落到自己的 outbox 表（`session_id, format_version, acked_seq`）；owner 迁移或进程重启时：

```text
1) 读 acked_seq；没有就从 inheritedEventCount（fork 继承切点）开始
2) sessionPersistence.open(id, 'read') → handle.read(offset, length) 分页回放
3) 逐页 upsert（幂等键 P3），页确认后推进 acked_seq
4) 转入 live：订阅 session/event，从 acked_seq + 1 继续
```

**两个真坑**，都会让 live 与 replay 折出不同答案：

- **中断轮次的补写归恢复方，不归采集端**。崩溃留下的冷日志缺 `tool/result`、`step/end`、`turn/end`；`agent-loop` 恢复时会**追加**合成事件，而 `session-query` 只在内存里补。采集端如果自己造 closer，就会和生产端造出两份不同的「事实」。正确做法是只采日志里真实存在的事件，未闭合的轮次标 `open`，等合成事件到达后自然关闭。
- **`readSession()` 是 O(n) 全量 replay**，还要按 surface 语义校验。它适合抽样巡检与导出，**不适合**每次补齐；补齐走句柄分页读，完整性校验按天抽样跑。

### 12.3 存储：一层事实表 + 三层物化（P6、P7）

| 层 | 内容 | 写放大（相对 L0，⟨估⟩） | 谁读 |
|---|---|---|---|
| L0 权威日志 | `session-persistence` 的 JSONL 或对象存储归档 | 1×（不动） | 恢复、审计、对账 |
| L1 事件事实表 | 一行一事件：`(session_id, version, seq, type, turn, step, ts, payload_ref, bytes)` | 1× | 点查、范围扫、重放 |
| L2 物化读模型 | `turns` / `steps` / `tool_calls` / `usage` / `surface_ops` | ≈0.15× | 大纲、统计、列表 |
| L3 检索索引 | 倒排（语义文本）、聚合 rollup、可选向量 | 0.2～0.5× | 全文、聚合、相似召回 |

L2 的行数就是 turn 数：**D07 的 25 事件 → 2 行大纲**（第 4 节）。这个比例放大到百万事件的会话仍然是「每 turn 一行」，所以它进得了 OLAP，而 L1 进不去。

四层的保留策略必须分开配：L0 按权威日志永久保留，L1 明细留 30～90 天，L2 因为只有 turn 级而长期保留，L3 跟随 L1 一起淘汰。全是显式 Config + 定期 compaction，不做「默认永久」。

大载荷出表（P6）：`tool/result` 正文、`assistant/message` 嵌入的紧凑流、附件字节都不进 L1/L2，走 spill 或对象存储，行内只留 `{ locator, digest, bytes, contentType }`。阈值必须是显式 Config（`spillThresholdBytes`），读回时权限跟着会话 owner 走。

这里有一块只有 sidecar 拿得到的原件：`tools/result` 交出的**策略处理后最终值**。它按 `callId` 先到、等 `session/event` 的 `tool/result` 落地后才关联到 `seq`（官方检查器的两段游标就是这个顺序），所以正确做法是「按 callId 暂存 → 关联到 seq → 写 spill → 行内只留 locator」。只跑 follow 的部署必须接受这一列永远为空，不要试图从日志正文反推。

surface 不能事后重算（P8）：模型可见历史按 `surfaceOp` 折叠，`replace` 会遮蔽被顶替的节点，`tool/call` 根本不是可见历史节点。检索层若拿「所有消息事件」自己拼一遍，压缩过的会话会拼出与模型当时所见不同的历史。两条硬规则：

- L1 原样保留每条事件的 `surfaceOp`；
- L2 的 `surface_ops` 在**采集期**就按 `foldSurface` 算出 `current / shadowed / log-only` 三态（与 `session-query` 同口径），查询期只读结果。

### 12.4 检索：四条读路径，四种索引（P9）

| 路径 | 问句 | 索引 | 分页 | 预算 |
|---|---|---|---|---|
| 点查 | 第 37 个 turn 的第 3 步到底调了什么 | `(session_id, seq)` 主键 + `(session_id, turn, step)` 二级 | 无 | p95 < 20 ms ⟨待测⟩ |
| 范围 | 这个会话最近 20 个 turn 的大纲 | L2 `turns` 按 `(session_id, turn)` 聚簇 | 反向游标 `turn < ?` | p95 < 50 ms ⟨待测⟩ |
| 全文 | 哪个会话里出现过「flaky 测试」 | L3 倒排 | 复合游标 `(score, session_id, seq)` | p95 < 200 ms ⟨待测⟩ |
| 聚合 | 本周 token 用量 / 工具耗时 TopN | L3 rollup | 时间桶 | p95 < 1 s ⟨待测⟩ |

全文口径不要另起一套：`session-query` 已经定义了「哪些事件产什么语义文本」与 `snippetChars: 240` 的摘要预算。采集端复用同一套提取规则，检索结果才和 `searchEvents()` 对得上；中文分词器是部署选择（FTS5 分词 / trigram / ES 的 IK 三者不等价），选一个写进 Config 并用契约测试钉住行为。

不要用 offset 分页：轨迹是 append-only 的，翻页过程中新来 200 个事件就会让 offset 页重复或漏行。游标必须是 `(turn, seq)` 或 `(score, session_id, seq)` 这类稳定复合键——官方 SQLite 后端也是游标分页。

权限是查询层的第一道过滤，不是应用层的事后校验：租户/工作区必须同时是分区键与行级谓词，只靠调用方传一个会话 id 迟早越权。跨会话的全文与聚合默认只在调用者可见的分区内做，越界返回空结果而不是 403——后者本身就是一次存在性泄漏。

面向模型的检索（可选但值得做）：注册 `trajectory_search` 工具，返回**日志坐标 + 有界摘要**，不是新事实：

```text
{ sessionId, turn, seq, kind: 'tool-call', summary: '…', locator?: '…' }   // summary ≤ 200 字
```

模型要原文就再走一次范围读或 `readSession()` 分页。这样既不违反「模型可见 ⟺ 已记录」，也不会把几十 KB 的工具输出塞进上下文。

### 12.5 推送：尾部优先，增量流（P10）

官方 `ui-trajectory` 的加载语义是定好的：先挂**尾部 50 个节点**，向上滚动再向前分页；流式期间跟随尾部，一向上滚就暂停跟随。分布式版照抄，不要发明「一次推全量」：

- Host 侧用 typert 的 `@Remote({ mode: 'stream' })` 推增量（官方 tool-results 检查器就是这个模式）；
- 首帧只给 `asOfSeq` + 尾部窗口，向前分页用 `(beforeSeq, limit)`；
- `limit` 与 `windowMax` 都是 Config，不是常量。

### 12.6 吞吐：把预算写成能对账的表（P4、P5）

容量账（⟨估⟩ 假设 + ⟨算⟩ 乘法；每个假设都写在括号里）：

```text
单会话：100 turn × 12.5 事件/turn = 1.25k 事件      （D07 实测 25 事件 / 2 turn = 12.5）
单事件行内：≈ 0.8 KB                               （信封 + assistant 文本；工具正文已出表）
→ L1 ≈ 1.25k × 0.8 KB ≈ 1 MB/会话；L2 ≈ 100 行 × 0.5 KB ≈ 50 KB/会话
→ 10 万会话：L1 ≈ 100 GB；zstd 压 3～5× 后 ≈ 20～35 GB
```

写入侧只守三个预算，其余都是它们的函数：

| 预算 | 目标 | 怎么保证 |
|---|---|---|
| 热路径单事件 | 同步 O(1)，p99 < 20 µs ⟨待测⟩ | 不深拷贝、不序列化、不 await、不折叠 |
| 批落段 | 1 MiB / 1000 条 / 200 ms，先到先发 | 有界 outbox + 单刷写协程 |
| 端到端可见 | live → 可查 ≤ 2 s ⟨待测⟩；冷补 ≤ 5 min/百万事件 ⟨待测⟩ | 段可见即提交水位，索引异步 |

背压（P5）必须显式选一条，不能靠周期性丢包：

| 情况 | 动作 | 代价 |
|---|---|---|
| outbox ≥ 80% | 停止行内化大载荷，全部转 spill | 查询多一跳 |
| outbox 满 | 只保留边界事件（`turn/*`、`step/*`、`tool/call`、`tool/result` 的信封），明细丢弃并记 `dropped_ranges` | 事后按水位回退补齐 |
| 补齐也追不上 | 采集端降级为「只记会话 + 水位指针」，全量从 L0 重建 | 延迟升高，但绝不阻塞 agent |

这张表只有一个理由：**agent loop 的时延不能被观测系统绑架**。日志是权威，轨迹丢了可以重建；模型慢一秒，用户就多等一秒。

### 12.7 一致性、恢复与演进（P11、P12）

| 故障 | 丢什么 | 怎么补 | 代价 |
|---|---|---|---|
| collector 崩溃 | outbox 尾部未确认 | 从 `acked_seq + 1` 重放 L0 | O(缺口) |
| 段已落盘、索引未建 | 查询看不到新事件 | 幂等重建索引段 | 后台 |
| 重复投递 | 无（幂等 upsert） | — | — |
| 未知事件类型 | 不能丢 | 原样进 `trajectory_unknown`，带 `version` | 查询忽略，审计可见 |
| 会话格式升级 | 旧 `version` 行不可解释 | 双写窗口内新旧并列，读侧按 `version` 路由 | 存储翻倍一个窗口 |

三个必须写进代码的约束：

- **脱敏在写入口一次做完（P11）**：复用 `sessionTelemetry/record` 那套 waterfall 的位点与 fail-closed 语义（监听器抛错就拦下这一条）。下游补刀必然漏。
- **水位提交在段可见之后**：先落段（`flush` 语义的屏障），再提交 `acked_seq`，最后让索引可见。顺序反了就是「水位说采过了、查询查不到」。
- **`header.version` 是路由键，不是装饰**：L1/L2 行必须带它，未知版本走单独分区，绝不与当前版本混读（对应 Session「遇到不认识的格式就拒绝读取」）。

最后是对账，也是本附录和前十一节真正接上的地方：同一条日志，两条路径必须折出同一个答案。

```ts
const snapshot = await ctx.sessionQuery.readSession(sessionId)
const oracle = foldTurns(snapshot.events)                    // 第 1 节的纯函数
const served = await trajectory.query.turns(sessionId)       // 生产管道

const fields = ['steps', 'toolCalls', 'inputTokens', 'outputTokens', 'reason', 'prompt'] as const
const pick = (turn: Turn) => Object.fromEntries(fields.map(field => [field, turn[field]]))
assert.deepEqual(served.map(pick), oracle.map(pick))
```

再加一条标准口径对账：官方 `sessionStats` 的 `turns` 必须等于 L2 里「至少有一个已关闭 step 的 turn」计数（它明确不计被拒绝的空轮），`steps` 必须等于 L2 的已关闭 step 数。这两条断言一起，比任何仪表盘都更能证明「分布式没把数据搞坏」。

### 12.8 六个反模式

| 反模式 | 为什么错 | 正确做法 |
|---|---|---|
| 在 `session/event` 里直接折叠或写库 | 把 I/O 摊进追加路径，模型 step 时延跟着存储抖动 | 入队 + 异步刷写 |
| 查询时重算 surface | 与压缩历史分叉 | 采集期算三态（P8） |
| 把工具全文写进事件表 | 行宽过大、压缩失效、权限难收敛 | 出表 + locator |
| 用 offset 分页 | append-only 下必然重复或漏行 | 复合游标 |
| 每个事件一次 `flush` | 写放大上千倍，磁盘先扛不住 | 批量 + 轮次边界屏障 |
| 往会话日志里新增轨迹事件 | 污染模型可见面，格式一代代背下去 | 轨迹只读日志；确需留痕用独立派生表 |

官方没有给生产插件留写日志的通道：`appendPluginRecord` 的 `plugin:<owner>/<record>` 约定只对 `packages/experimental/` 开放，仓库外插件同样被禁止。生产插件的留痕只能放在自己的存储里。

### 12.9 落地顺序

| 里程碑 | 交付 | 验收 |
|---|---|---|
| M0 | 采集 + outbox + 水位（单机） | 崩溃重启后 `acked_seq` 无缺口、无重复 |
| M1 | L1 + L2 + 点查/范围 | `foldTurns` 差分测试全绿；`sessionStats` 对账相等 |
| M2 | 全文 + 游标分页 + 增量推送 | p95 达标；窄屏与长历史分页不重复、不漏行 |
| M3 | 分片 + 冷补 + 降级 | 拔掉一个 collector，水位自动迁移且不重不漏 |

每一档都先跑 M0 的契约测试（照 `runPersistenceContract` 的写法，把「单写者、连续 seq、水位单调」做成可复用 suite），再谈性能。顺序反了，压测出来的数字没有意义。

上一篇：[D06 · dsh 的会话日志示例](../D06-dsh-session-demo/README.md) ｜ 下一篇：[D08 · dsh 的人机协作示例（HITL）](../D08-dsh-hitl-demo/README.md)
