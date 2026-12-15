# D06 · dsh 的会话日志示例

dsh 没有独立的「聊天记录数据库」：**会话日志就是唯一事实来源**——turn/step 边界、消息、工具调用与结果、标题、请求锚点，全在一条 append-only 事件流里。本示例用脚本化适配器离线播种真实 turn，逐个验证这条流的六个观察面，再验证两个「流之外」的机制：**会话格式迁移链 v0 → v4** 与 **`session-telemetry` 上报后端**。全部场景离线、不需要 key；`@deepseek-ai/*` 0.3.0-rc.2、`@deepseek-ai/cordis` 4.2.0。

> **先跑起来**
>
> ```bash
> cd examples/D06-dsh-session-demo
> pnpm install
> pnpm start          # 打印 S1–S8 八段：一条 turn 的 17 条记录、flush 落盘、resume 重建 + 跑 3 条断言
> ```
>
> **学完你能** —— 说清会话日志的 append-only 语义，并用 projection 从日志里还原标题与模型可见历史。
> **前置** —— D05（agent 循环）；全程离线，不需要 key。

![D06 · 会话日志：append-only 事件流的写入、落盘与读取](diagrams/session-log-flow.svg)

交互版：[session-log-flow.html](diagrams/session-log-flow.html) · IR 源：[session-log-flow.architecture.json](diagrams/session-log-flow.architecture.json)

## 0 知识点清单

本篇 十三 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 会话日志是唯一事实来源：append-only，seq 从 0 连续递增 | 第 3 节 · `src/index.ts:67` |
| K2 | flush 是唯一耐久性检查点：append 本身不做 I/O | 第 4 节 · `src/index.ts:75` |
| K3 | live 与 persisted 是两个独立标志，列表 live-preferred | 第 4 节 · `src/index.ts:104` |
| K4 | 标题是日志的投影：没有 title-llm 时回退首条人类消息 | 第 5 节 · `src/index.ts:112` |
| K5 | 模型可见历史是日志的投影：边界与调用事件不进可见历史 | 第 5 节 · `src/index.ts:132` |
| K6 | resume 是重建不是读取：身份一致、事件只增不减 | 第 6 节 · `src/index.ts:149` |
| K7 | 会话格式是代际的：一代一个相邻迁移，链上事件数不单调 | 第 7 节 · `src/session-format-chain.ts:123` |
| K8 | v3→v4 必须绑定子会话事实，空数组也是显式声明 | 第 7 节 · `src/session-format-chain.ts:119` |
| K9 | 官方「一次编排」与手工逐级必须逐条相同 | 第 7 节 · `src/session-format-chain.ts:170` |
| K10 | 迁移只读原件：读访问在内存迁，写访问才发布后继代 | 第 7 节 · `src/scenarios/format-migration.ts:150` |
| K11 | 遥测是部署侧接缝：emit 非阻塞入队 / flush 提示 / shutdown 排空 | 第 8 节 · `src/plugins/memory-telemetry.ts:35` |
| K12 | ledger 一条权威事件一条记录，severity 预映射，ops 记录不带 sourceEvent | 第 8 节 · `src/scenarios/telemetry.ts:145` |
| K13 | 装配走声明式：patch 清单是唯一装配来源，boot() 是唯一入口 | 第 2 节 · `src/harness.ts:40` · `src/plugins/word-count.ts:21` · `src/plugins/scripted-adapter.ts:75` |

## 1 机制：一条流、一个检查点、四个读面

- **写**：`session.append()` 是唯一写入路径；每条事件带从 0 连续递增的 `seq`。消息类（surface-eligible）事件必须带 `surfaceOp`（`'append'` 或 `{ op: 'replace', startSeq, endSeq }`），声明它如何进入模型可见历史——compaction 的影子计价就建立在这个声明上。
- **落盘**：`ctx.sessions.flush(session)` 是唯一耐久性检查点——分发 awaited 的 `session/flush`，JSONL 后端在其中把缓冲批写盘；`append` 本身不做 I/O。**读存储之前必须先 flush**，且必须走这个入口、不要裸发 `ctx.parallel('session/flush', …)`：一个 owner，一条检查点。
- **读**：`ctx.sessionQuery` 一个服务四个面——`readSession`（精确读）、`listSessions`（列表）、`readTitle`（标题）、`readSurface`（模型可见历史）。同步快照 `session.events` 已弃用，新代码一律走异步读。

落盘入口本身（`core/session-store/src/index.ts:757-760`）：

```ts
  async flush(session: SessionInterface): Promise<boolean> {
    const { carrier } = this.liveEntryFor(session)
    const callbackArgs: unknown[] = [session]
    const callbacks = collectSessionCallbacks(this.ctx, [carrier, 'session/flush', session])
```

出处：`sources/deepseek-harness/packages/core/session-store/src/index.ts:757-760`

标题与模型可见历史都是**投影**：标题由 session-title 折叠日志产生，没有 title-llm 时回退首条人类消息（`fallbackMaxWords` / `fallbackMaxBytes`）；`readSurface` 把日志折成模型可见消息序列，是「历史进入下一次请求」的原料。

落盘布局是 `<root>/<项目 slug>/<会话 id>/<代际文件名>`：slug 把 cwd 拍平成目录名，会话 id 逐码元转义成单段（`~XXXX`），任意字符串 id 都逃不出目录（`session-persistence-jsonl/src/format.ts:203-238`）；首行是 `session` 头记录，其后每事件一行。

`listSessions()` 用两个**独立**标志描述一个会话：`live`（本进程持有它的 agent）、`persisted`（后端盘上有文件）。刚建未 flush 是 live=true / persisted=false，dispose 且 flush 过的反过来；列表优先显示 live 版本，这就是 live-preferred。

`agents.resume({ resumeSessionId })`（`core/agent/src/index.ts:205`）是**重建**而不是读取：加载日志、重放事件、在原身份上重建 agent 与全部投影，再追加一条恢复锚点。因为锚点是追加的，判据是「事件数 >= 恢复前 且 身份一致」，不是相等。

## 2 装配：九行底座 + 五行会话设施 + 三个自写插件

**考点** —— K13

根配置留空（`cordis.yml` 就是 `[]`），装配全部来自 [cordis.patch.yml](cordis.patch.yml)。在 agent-loop 的九行底座（timer / system-prompt / tools / tool-registry-native / session / session-projection / agent / llm / agent-loop）之上追加五行：

| 行 id | 作用 / 注入 |
|---|---|
| `session-log-deepseek` | 官方 v4 编解码；`inject = ['deepseekLlmApiExtensions', 'sessions']` |
| `deepseek-llm-api-extensions` | 上一行注入的扩展字段——**缺这一行，编解码行永远 pending** |
| `session-persistence-jsonl` | 落盘；`compression: none` 是刻意的演示选择（默认 zstd，`session-persistence-jsonl/src/index.ts:69`），为了肉眼可读的文件 |
| `session-query-sqlite` | 读取面 `ctx.sessionQuery`；`:memory:` + `openAt: never`——不落索引文件，精确读照常可用 |
| `session-title` | 标题投影；只挂规则回退，不挂 title-llm |

再加三个自写插件，共十七行。它们同样走声明式，全程在位、随整树 dispose 回收：

```yaml
    # 最小的 SessionTelemetryBackend：内存后端，服务键 sessionTelemetry。
    # 协调器随装配上线（capture: live），此后每个会话的每条权威事件都会产生一条 ledger 记录。
    - id: memory-telemetry
      name: ./src/plugins/memory-telemetry.ts

    # 自写插件也走声明式：工具、脚本化适配器与遥测后端全程在位，随整树 dispose 回收。
    - id: word-count
      name: ./src/plugins/word-count.ts

    - id: scripted-adapter
      name: ./src/plugins/scripted-adapter.ts
```

出处：`examples/D06-dsh-session-demo/cordis.patch.yml:74-84`

`node:sqlite`（`:memory:`）在 Node 26 与 Bun 1.4.5 上都可用。

## 3 场景①：一条真实 turn 就是 17 条记录（S1）

**考点** —— K1

**装配**——`scripted-adapter` 一行的 apply 里 `ctx.llm.registerAdapter(['lab-scripted'], new ScriptedAdapter())` 就把剧本路由挂上；`registerAdapter()` 内部走 `ctx.effect`，fiber 销毁时路由自动回收。剧本按 model 分步：`seed` 的第 1 步调 `word_count`、第 2 步给最终回答。

**驱动**——播种后直接读日志，并用 `assert` 钉住 seq 稠密：

```ts
const sessionId = SessionId(`session-demo-${Date.now().toString(36)}`)
const handle = await ctx.agents.create({
  sessionId,
  meta: { cwd: process.cwd() },
  agentOptions: { provider: 'lab-scripted', model: 'seed' },
})
const agent = handle.agent
agent.followup(userMessage('统计一下这段文本的词数'))
await agent.whenIdle()

// ── S1：日志结构与 seq 不变量 ──────────────────────────────────────────────
console.log('\n=== S1 日志结构与 seq 不变量 ===')
const snapshot = await ctx.sessionQuery.readSession(sessionId)
console.log(`事件数：${snapshot.events.length}`)
const types = new Map<string, number>()
for (const event of snapshot.events) types.set(event.type, (types.get(event.type) ?? 0) + 1)
console.log(`类型分布：${[...types].map(([type, count]) => `${type}×${count}`).join(', ')}`)
assert(snapshot.events.every((event, index) => event.seq === index), 'seq 必须从 0 开始连续递增')
```

出处：`examples/D06-dsh-session-demo/src/index.ts:50-69`（锚点 [K1] 在 :67）

**实测**：

```text
=== S1 日志结构与 seq 不变量 ===
事件数：17
类型分布：agent/inbox/spliced×2, turn/start×1, step/start×2, system/message×1, user/message×1, request/header×1, request/context×1, session/title×1, assistant/message×2, tool/call×1, tool/result×1, step/end×2, turn/end×1
seq 连续性校验通过（从 0 开始逐条 +1）
```

**机制**——这 17 条全在同一条流里、按 `seq` 排列，没有任何「另一张表」参与；`seq 连续性校验通过` 这行是 `every((event, index) => event.seq === index)` 的实测结果，不是文案。

## 4 场景②：flush 才落盘，列表合并两个来源（S2 + S3）

**考点** —— K2、K3

**装配**——`session-persistence-jsonl`（落盘）与 `session-query-sqlite`（读取面）两行，见第 2 节表格；落盘根目录是 `!!js dshHomePath('sessions')`，即本工程内 `.dsh-home/sessions`。

**驱动**——flush 一次，再在 `.dsh-home/sessions` 下递归找包含本会话 id 的 `.jsonl`（目录按项目路径 slug 组织）；然后问列表服务：

```ts
const flushed = await ctx.sessions.flush(agent.session)
console.log(`sessions.flush 返回：${flushed}`)
// …walk() 递归遍历 .dsh-home/sessions，收集所有 .jsonl 路径…
const files = walk(resolve(HOME, 'sessions'))
const mine = files.find(file => readFileSync(file, 'utf8').includes(String(sessionId)))
if (mine === undefined) throw new Error('断言失败：flush 之后应当找到本会话的 JSONL 文件')
const lines = readFileSync(mine, 'utf8').trim().split('\n')
console.log(`落盘文件：${relative(ROOT, mine)}（${lines.length} 行）`)
const firstRecord = JSON.parse(lines[0]!) as { type?: string; event?: { type?: string } }
console.log(`首行记录类型：${firstRecord.type ?? firstRecord.event?.type ?? '(见文件)'}`)
assert(lines.length >= snapshot.events.length, '落盘行数不应少于事件数')
// …S2 到此；S3 直接问列表服务…
const records = await ctx.sessionQuery.listSessions()
const record = records.find(row => String(row.header.id) === String(sessionId))
if (record === undefined) throw new Error('断言失败：会话应当出现在列表里')
console.log(`语料会话数：${records.length}（live ${records.filter(row => row.live).length} 条）`)
console.log(`本会话：live=${record.live} persisted=${record.persisted}`)
assert(record.live && record.persisted, '在位且已 flush 的会话应当 live 且 persisted')
```

出处：`examples/D06-dsh-session-demo/src/index.ts:74-104`（锚点 [K2] 在 :75）

**实测**：

```text
=== S2 JSONL 落盘 ===
sessions.flush 返回：true
   …（略）
语料会话数：1（live 1 条）
本会话：live=true persisted=true
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 8–15 行）

**机制**——17 条事件写成 **18 行**（首行头记录 + 每事件一行，见第 1 节）。`live=true persisted=true` 是「flush 之后才 persisted」的直接证据；语料会话数会随 `.dsh-home` 里累积的往次会话变化，所以对比双运行时前先清空它。

## 5 场景③：标题与模型可见历史都是日志的投影（S4 + S5）

**考点** —— K4、K5

**装配**——`session-title` 只挂规则回退（`fallbackMaxWords: 5` / `fallbackMaxBytes: 40` / `maxTitleBytes: 80`），刻意不挂 `session-title-llm`：这样标题完全由日志折叠出来，不含模型参与。

**驱动**：

```ts
const title = await ctx.sessionQuery.readTitle(sessionId)
console.log(`当前标题：${title?.title ?? '(尚无)'}`)
assert(title !== undefined && title.title.length > 0, '规则回退应当产生标题')

// ── S5：模型可见历史 ───────────────────────────────────────────────────────
console.log('\n=== S5 模型可见历史 ===')
const surface = await ctx.sessionQuery.readSurface(sessionId)
```

出处：`examples/D06-dsh-session-demo/src/index.ts:113-134`（锚点 [K4] 在 :112）

**`readSurface` 干什么**——它回答的是「下一次请求会发给模型什么」：先把整条日志回放一遍做 surface 校验（seq 从 0 稠密、`surfaceOp` 合法、`replace` 端点与引用完整），再按 model-history 顺序返回**当前仍可见**的消息事件。返回 `SessionSurfaceSnapshot`，四个字段各有分工：

| 字段 | 含义 |
|---|---|
| `session` | 与 `events` 来自同一次 corpus 观察的 header 克隆 |
| `events` | 当前可见历史节点，按模型历史顺序（不是 seq 顺序）排列 |
| `capturedThroughSeq` | 本次观察覆盖到的最大原始 seq，空日志为 `null` |
| `inheritedEventCount` | fork 继承前缀的事件数，用来区分继承与自有事件 |

只有四类消息事件能进可见历史：`system/message`、`user/message`、`assistant/message`、`tool/result`。压缩（compaction）和裁剪（tool-result-pruner）通过 `surfaceOp: { op: 'replace', startSeq, endSeq }` 遮蔽旧条目——日志里原始事件一条不删，只是不再进入可见历史。所以「模型可见历史」是日志的一个投影，不是日志的副本：日志给运维和审计，它给模型。

**实测**：

```text
=== S4 标题投影 ===
当前标题：统计一下这段文本的词数

=== S5 模型可见历史 ===
可见历史节点：5 个（system/message×1, user/message×1, assistant/message×2, tool/result×1）
```

**机制**——`turn/start`、`step/*`、`tool/call`、`request/*` 都是运行时记账，**不进可见历史**（`assert(!surfaceTypes.has('turn/start') && !surfaceTypes.has('tool/call'))` 就是这句）；`tool/result` 进，因为模型要看到工具结果。注意 `tool/call` 不是「信息丢了」：调用名与参数以 `tool-call` 内容块嵌在那条 `assistant/message` 里，模型靠它把结果对上号——断言排除的是**独立节点**，不是调用信息。

## 6 场景④：resume 在原身份上重建，日志只增不减（S6）

**考点** —— K6

**装配**——不加任何行：resume 用的是场景 ② 已 flush 的那份日志。

**驱动**——dispose 掉原 agent，再从日志恢复，然后比身份与事件数：

```ts
await handle.dispose()
const resumed = await ctx.agents.resume({ resumeSessionId: sessionId })
try {
  const after = await ctx.sessionQuery.readSession(sessionId)
  console.log(`恢复后 agent 身份：${resumed.agent.id}（原 ${sessionId}）`)
  console.log(`事件数：恢复前 ${before} → 恢复后 ${after.events.length}`)
  assert(String(resumed.agent.id) === String(sessionId), '恢复出的 agent 身份应当与原会话一致')
  assert(after.events.length >= before, '恢复不应丢事件')
} finally {
  await resumed.dispose()
}
```

出处：`examples/D06-dsh-session-demo/src/index.ts:148-160`（锚点 [K6] 在 :149）

**实测**：

```text
=== S6 从日志恢复 ===
恢复后 agent 身份：<session-id>（原 <session-id>）
事件数：恢复前 17 → 恢复后 18
```

**机制**——恢复后 id 与原会话完全一致（同一个 `SessionId`），事件数 17 → 18：多出来的那一条是**恢复锚点**，追加而不是改写。disposer 是一种**能力**——持有它才能消费这个 agent，所以示例在 `finally` 里 dispose 恢复出来的 handle。

## 7 场景⑤：会话格式迁移链 v0 → v4（S7）

**考点** —— K7、K8、K9、K10

### 7.1 代际，而不是一个大版本号

磁盘上的文件名**就是**代际，解析只有一条正则（`session-format/src/filename.ts:5`、`:14-17`）：v0 保留最初的 `session.jsonl`，之后每代 `session.vN.jsonl`。一代一个**相邻**迁移包，每个只负责 `vN → v(N+1)`：

| 包 | 这一级做什么 |
|---|---|
| `dsh-session-format` | 机制本体：`SessionFormatMigration` / `…Stage` / `…Catalog` 契约、链的编译与唯一性校验 |
| `dsh-session-format-v0-to-v1` | 冻结的 v0 物理编解码 + **恒等**升版；顺带归一 v0 旧词法（`compact/*` → `compaction/*`、遗留 message id、包裹式 steering） |
| `dsh-session-format-v1-to-v2` | 把顶层 `assistant/chunk` 折进 `assistant/message.stream`（v2 起 chunk 只存在于消息体内） |
| `dsh-session-format-v2-to-v3` | 把 `request/header.header.system` 提升成**受保护的 system 头**消息；surfaceOp 端点改名 `startSeq/endSeq`；PTC 词汇改名 |
| `dsh-session-format-v3-to-v4` | `tool/result` 的包裹式内容升成一等 `tool` 角色消息；消息来源词汇重写；未知可忽略事件加 `plugin:` 命名空间 |
| `dsh-session-format-catalog` | build-static 目录：5 个 codec + 4 条相邻迁移 + 当前格式校验，装配成 `readHeader` / `createRestore` |

契约三件套（`session-format/src/types.ts:45-67`）与**流式** stage（`types.ts:142-157`）是关键：`transformEvent` 进一条源事件、同步吐出零到多条目标事件，`finish(context)` 收尾并返回继承前缀长度——所以事件数在链上**不单调**，这正是本场景要打印的东西。

### 7.2 样本：`fixtures/session-v0.jsonl`

26 条事件、2 个 turn，覆盖链上的主要分叉：两条 `assistant/message` 各带 5 条 `assistant/chunk`、一次工具调用（`tool/call` + 包裹式 `tool/result`）、两次 `request/header`。首行是 v0 物理 header，字段集合被 v0 编解码器固定（`v0-to-v1/src/codec.ts:21-22`）：

```json
{"type":"session","version":0,"id":"session-v0-migration-sample","createdAt":1764000000000,"delegationDepth":0}
```

出处：`examples/D06-dsh-session-demo/fixtures/session-v0.jsonl:1`

三个刻意选择：

- **不写 `cwd`**：后端按 `projectKey(header.cwd)` 决定项目目录（`session-persistence-jsonl/src/format.ts:225-257`、`:267-269`），没有 cwd 就落在固定的 `_no-cwd/`——样本因此不绑定任何人的主目录或仓库路径。
- **`request/header.reason` 只能是 `initial`/`resume`/`change`/`series`**：写 `follow-up` 会在 v0 payload 校验里直接报 `must be one of …`（第一版样本就是这么红的）。
- **seq 必须从 0 且稠密**：v0 关系校验、v2→v3、v3→v4 都会拒绝非稠密 seq（`v0-to-v1/src/validation.ts:133`、`v2-to-v3/src/migration.ts:45`、`v3-to-v4/src/migration.ts:66`）。

### 7.3 逐级跑：每级的版本号与事件数

`src/session-format-chain.ts` 只调公开接缝，对每条相邻迁移各建一个 stage 串起来：

```ts
  const edges = [sessionFormatV0ToV1, sessionFormatV1ToV2, sessionFormatV2ToV3, createSessionFormatV3ToV4([])]
  const levels: ChainLevel[] = []
  for (const [index, edge] of edges.entries()) {
    if (header.version !== edge.fromVersion) {
      throw new Error(`迁移链断档：v${header.version} 没有对应的 v${edge.fromVersion}→v${edge.toVersion} 一级`)
    }
    const targetHeader = edge.migrateHeader(header)
    edge.validateTargetHeader(targetHeader)
    const stage = edge.createStage({
      sourceHeader: header,
      targetHeader,
      sourceInheritedEventCount: inheritedEventCount,
      sourceKind: index === 0 ? 'decoded' : 'transformed',
    })
    const collector = new SessionFormatEventCollector()
    for (const event of events) stage.transformEvent(event, collector)
    inheritedEventCount = stage.finish(collector)
    levels.push({
      from: edge.fromVersion,
      to: edge.toVersion,
      headerVersion: targetHeader.version,
      eventsBefore: events.length,
      eventsAfter: collector.values.length,
      typesAfter: typeHistogram(collector.values),
    })
    header = targetHeader
    events = collector.values
```

出处：`examples/D06-dsh-session-demo/src/session-format-chain.ts:121-149`（锚点 [K7] 在 :123）

实测（逐级 `header.version` 与事件数）：

| 级 | version | 事件数 | 这一级动了什么 |
|---|---:|---:|---|
| 物理解码 v0 | 0 | 26 | 10 条 `assistant/chunk` 是 10 条独立事件；`tool/result` 还是包裹式 |
| v0 → v1 | 1 | 26 → 26 | 恒等升版 + 旧词法归一 |
| v1 → v2 | 2 | 26 → **16** | 10 条 chunk 折进 2 条消息的 `stream` 字段 |
| v2 → v3 | 3 | 16 → **17** | 补出 1 条受保护的 `system/message` 头（首个 `step/start` 处） |
| v3 → v4 | 4 | 17 → 17 | `tool/result.message.role` 由 `user` 包裹升为 `tool`；`source.kind` 归一为 `system-prompt` |

链的终点必须过**当前格式**的全部校验：`restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)`（`session-format-catalog/src/generated.ts:32-42`）会用装着的 `Session` 包重放一遍（`Session.fromRestore`），角色、surfaceOp、继承前缀任何一处不对都抛。交叉校验：官方「一次编排」`createSessionFormatCatalogWithChildren([]).createRestore(…)` 必须给出**逐条相同**的 header 与事件流（`onceMatchesWalk=true`）——这证明手工逐级与服务实走的路径是同一批迁移、同一批校验器。

### 7.4 让当前 session 服务自己打开它

把样本按代际名放进 `.dsh-home/sessions/_no-cwd/session-v0-migration-sample/session.jsonl`，然后什么都不做，直接问服务：

```ts
  const before = await ctx.sessionPersistence.stat(SessionId(fixtureId))
  if (before === undefined) throw new Error('断言失败：后端应当发现刚落盘的 v0 会话')
  const located = before.location?.path === undefined ? '(无)' : relative(ROOT, before.location.path)
  say(`读访问前：formatStatus=${before.formatStatus ?? '(无)'}，location=${located}`)
  assert(before.formatStatus === 'migration-required', 'v0 代际应当被分类为 migration-required')

  const snapshot = await ctx.sessionQuery.readSession(SessionId(fixtureId))
  const served = snapshot.events.map(event => `${event.type}:${event.seq}`)
  say(`sessionQuery.readSession：header.version=${snapshot.session.version}，事件 ${snapshot.events.length} 条`)
  say(`类型分布：${typeHistogram(snapshot.events).join(', ')}`)
  assert(snapshot.session.version === walk.currentVersion, '服务读出的 header 必须是当前版本')
  assert(JSON.stringify(served) === JSON.stringify(eventKeys), '服务读出的事件序列必须与逐级迁移结果一致')
```

出处：`examples/D06-dsh-session-demo/src/scenarios/format-migration.ts:122-133`（锚点 [K10] 在 :150）

读出的 17 条与逐级跑逐条一致，`readSurface` 再折出 6 条模型可见消息。**迁移只读原件**：写访问发布后继代之后 `session.jsonl` 逐字节未变（`sourceUntouched=true`）——每一代是**不可变**文件，v4 是同目录新增的一份，旧代留着做回滚与审计。

### 7.5 四个按直觉会写错的点

1. **v3→v4 的默认声明会拒绝迁移**：`sessionFormatV3ToV4.createStage()` 直接抛 `SessionFormatUnsupportedMigrationError`（"… requires explicit historical child facts, including an empty array for a parent without children"，`v3-to-v4/src/migration.ts:23-25`）；必须用 `createSessionFormatV3ToV4(children)` 绑定子会话事实（`:34-39`），**空数组也算显式声明**。catalog 挂的正是会拒绝的那个声明（`catalog/src/generated.ts:30`），持久化后端用带 children 的工厂（`session-persistence-jsonl/src/index.ts:12`、`:710`）——所以最后一级要选对边。
2. **只有当前代有 encoder**：`encodeCurrentHeader` / `encodeCurrentEvent` 来自 catalog 的 `currentEncoder`，v0–v3 的 codec 只有 decode 侧（`v0-to-v1/src/codec.ts:50-68`）。「逐级重编码成下一代物理文件」这条路不存在；要验证落盘，就把 **v0 原件**放回去让服务自己迁（7.4）。
3. **迁移是流式的，`finish()` 才有最终条数**：v2→v3 的 system 头在第一个 `step/start` 处顺带吐出（`v2-to-v3/src/migration.ts:71-73`、`:109-136`），不在任何源事件的一对一位置上。
4. **v0 的 header 必须与目录自洽**：写 `cwd` 就必须放在 `projectKey(cwd)` 的项目目录下，否则 `stat/open` 报 `corrupt session log …`（`session-persistence-jsonl/src/index.ts:1602-1620`）；样本不带 cwd 是刻意简化，不是格式要求。

附注：v0 编解码器还认 `assistant/chunk` 的三种打包行（`text-chunks` / `reasoning-chunks` / `tool-call-chunks`，`v0-to-v1/src/codec.ts:203-265`），本样本用逐条形态；`assistant/attempt` 在 v2 起才是一等事件，本样本不涉及。

### 7.6 实测：一次 v0 → v4 的全链

```text
=== S7 会话格式迁移链 v0 → v4 ===
样本：fixtures/session-v0.jsonl（27 行 = 1 条 header + 26 条事件）
header.version = 0（disk 上的 v0 代际文件名是 session.jsonl）
物理解码：v0 → 事件 26 条，继承前缀 0
v0 → v1：header.version=1，事件 26 → 26（±0）；turn/start×2, step/start×2, user/message×2, request/header×2, assistant/chunk×10, assistant/message×2, tool/call×1, tool/result×1, step/end×2, turn/end×2
v1 → v2：header.version=2，事件 26 → 16（-10）；turn/start×2, step/start×2, user/message×2, request/header×2, assistant/message×2, tool/call×1, tool/result×1, step/end×2, turn/end×2
v2 → v3：header.version=3，事件 16 → 17（+1）；turn/start×2, step/start×2, system/message×1, user/message×2, request/header×2, assistant/message×2, tool/call×1, tool/result×1, step/end×2, turn/end×2
v3 → v4：header.version=4，事件 17 → 17（±0）；turn/start×2, step/start×2, system/message×1, user/message×2, request/header×2, assistant/message×2, tool/call×1, tool/result×1, step/end×2, turn/end×2
当前格式校验通过：v4，事件 17 条
官方一次编排（createRestore）与逐级跑逐条相同：true
样本落盘：.dsh-home/sessions/_no-cwd/session-v0-migration-sample/session.jsonl（v0 代际名 = session.jsonl）
读访问前：formatStatus=migration-required，location=.dsh-home/sessions/_no-cwd/session-v0-migration-sample/session.jsonl
sessionQuery.readSession：header.version=4，事件 17 条
类型分布：turn/start×2, step/start×2, system/message×1, user/message×2, request/header×2, assistant/message×2, tool/call×1, tool/result×1, step/end×2, turn/end×2
tool/result 已升为 v4 一等工具角色：role=tool toolCallId=v0-call-1
system/message 由 v2→v3 补出：id=v2-to-v3-system-f17d49ca…
模型可见历史：6 个节点（system/message×1, user/message×2, assistant/message×2, tool/result×1）
写访问后：formatStatus=current，目录内文件 session.jsonl, session.lock, session.v4.jsonl
v0 原件未被改写：true
```

## 8 场景⑥：`session-telemetry` 后端（S8）

**考点** —— K11、K12

### 8.1 接缝：三个成员 + 一条 waterfall

`SessionTelemetryBackend` 是「把会话事件发出去」的**部署侧**接缝：继承 cordis `Service`，服务键写死为 `sessionTelemetry`（`session-telemetry/src/index.ts:148-172`），一个 context 只能挂一个实现。后端只实现三个成员：

| 成员 | 契约 |
|---|---|
| `emit(record)` | **非阻塞入队**。它在会话事件热路径上同步执行，慢一点就拖慢 agent loop；抛出的异常会被协调器吞掉并记 warn |
| `flush?()` | 可选。「turn 结束」提示（协调器在 `session/flush` 时调），即发即忘；不实现就由后端自己的批处理节奏决定 |
| `shutdown()` | dispose 时被 `await`：排空队列、让 SDK 停下。reject 只记 warn，不会让整树拆解失败 |

外发记录词汇固定（`session-telemetry/src/index.ts:65-91`）：`channel`（`ledger` 一条权威事件一条 / `ops` 生命周期标记）、`time`、`severity`（捕获时**预映射**：`tool/result.message.isError`、`turn/end` 的 error reason、`agent-error` → `error`，其余 `info`）、`attributes`（最小身份：`session.id`、`session.format_version`、`event.type`、`event.seq`，可选 `session.cwd` / `session.parent_id` / `session.seed_length`；ops 改带 `telemetry.op`）、`body`（事件 `data` 的深拷贝）、`sourceEvent`（**不含 `data`** 的信封副本）。脱敏是另一半：`session-telemetry/record` 是一条 waterfall，协调器对每条外发副本跑一遍（`coordinator.ts:205-207`）——**本包不带任何规则**，没挂监听器就原样通过，本示例故意不挂（见第 12 节）。

### 8.2 最小实现

```ts
export class MemorySessionTelemetryBackend extends SessionTelemetryBackend {
  /** 需要 `sessions` 服务：live 捕获要扫一遍已在位的会话。 */
  static inject = ['sessions']

  /** 部署侧共享模式：本示例是「全量捕获」，不是仅反馈。 */
  override readonly sharing: SessionTelemetrySharingStatus = 'full'

  /** 已入队的记录（ledger 一条事件一条，ops 是生命周期标记）。 */
  readonly records: SessionTelemetryRecord[] = []
  /** 收到过多少次「turn 结束」flush 提示。 */
  flushHints = 0
  /** 协调器 dispose 时调了几次 shutdown。 */
  shutdowns = 0

  constructor(ctx: Context) {
    super(ctx)
    // 协调器把捕获侧装在本 fiber 上：fiber 销毁 → 监听器回收 + 等 shutdown()。
    new SessionTelemetryCoordinator(ctx, this, { capture: 'live' })
  }

  /** 非阻塞入队：热路径上只做一次 push。 */
  emit(record: SessionTelemetryRecord): void {
    this.records.push(record)
  }
```

出处：`examples/D06-dsh-session-demo/src/plugins/memory-telemetry.ts:37-60`（锚点 [K11] 在 :35）

`sharing` 是**部署模式披露**（`full` / `feedback-only` / `disabled`），不是投递回执；本示例 `full`，与官方 OTel 后端的默认 `feedback-only` 对照。`capture: 'live'` 由协调器兑现（`coordinator.ts:92` 起）：订阅 `session/created`（采纳 + 游标回放）、`session/event`（每条 append 一条记录）、`session/disposed`（终止边的 `shutdown` 标记）、`session/flush`（转成后端 `flush()` 提示）、`agent/error`（`channel: 'ops'`），并对挂载时已在位的会话做一次清扫；另一档 `capture: 'on-demand'` 只在后端显式 `captureSession()` 时读权威日志前缀。

### 8.3 一个 turn 的实测

S8 另起一个 `model: 'telemetry'` 的会话（脚本适配器按 model 分步，换 model 才能重新从工具步开始），走同一个工具 turn，然后 `sessions.flush()` + 整树 dispose：

```text
=== S8 session-telemetry 后端 ===
后端：MemorySessionTelemetryBackend（sharing=full，capture=live，服务键 sessionTelemetry）
turn 完成：权威事件 17 条；遥测 ledger 17 条 + ops 1 条
事件类型分布：agent/inbox/spliced×2, turn/start×1, step/start×2, system/message×1, user/message×1, request/header×1, request/context×1, session/title×1, assistant/message×2, tool/call×1, tool/result×1, step/end×2, turn/end×1
severity 分布：info×17
字段完整性（每条 ledger 的 channel/time/severity/attributes/sourceEvent/body）：true
tool/result 记录：severity=info，body 是 data 的深拷贝（253 字节）
ops shutdown 标记：{"channel":"ops","time":"<epoch-ms>","severity":"info","attributes":{"telemetry.op":"shutdown","session.id":"<session-id>"},"body":{"op":"shutdown"}}
flush() 提示：1 次（sessions.flush 触发）；shutdown() 由协调器在整树 dispose 时 await
样例 ledger 记录：{"sourceEvent":{"sessionId":"<session-id>","envelope":{"type":"turn/start","seq":1,"time":"<epoch-ms>"}},"channel":"ledger","time":"<epoch-ms>","severity":"info","attributes":{"session.id":"<session-id>","session.format_version":4,"event.type":"turn/start","event.seq":1,"session.cwd":"<cwd>"},"body":{"turn":1}}
样例 tool/result 记录：{"sourceEvent":{"sessionId":"<session-id>","envelope":{"type":"tool/result","seq":11,"time":"<epoch-ms>","sourceEventSeqs":[10],"surfaceOp":"append"}},"channel":"ledger","time":"<epoch-ms>","severity":"info","attributes":{"session.id":"<session-id>","session.format_version":4,"event.type":"tool/result","event.seq":11,"session.cwd":"<cwd>"},"body":{"turn":1,"step":1,"message":{"role":"tool","source…
遥测后端 shutdown() 被协调器 await：1 次
```

记录里打印的 `time` / `session.id` / `session.cwd` 会被替换成 `<epoch-ms>` / `<session-id>` / `<cwd>` 占位符，否则 Node 与 Bun 两次运行没法逐行对比；字段形态保持原样。

## 9 运行

```bash
cd examples/D06-dsh-session-demo
pnpm install             # @deepseek-ai/* 依赖（含自动安装的 peer）
#
pnpm start               # Node：八场景全离线，末行 SESSION_DEMO_OK
pnpm run start:bun       # Bun：不挂 ptc/subprocess，无需任何补丁，输出逐行一致
#
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
pnpm test                # node:test：3 条验收（迁移链 / 服务读取 / 遥测）
pnpm run test:bun        # bun test：同一批验收
```

入口是 [src/index.ts](src/index.ts)：官方 `boot()` 读 `cordis.yml` + patch 清单建起整棵树，工具、适配器与遥测后端随装配就位。三个类型层面容易踩的点：`ctx.sessionQuery` 的增补来自 `import type {} from '@deepseek-ai/dsh-session-query-sqlite'`（`ctx.sessionPersistence`、`ctx.sessionTelemetry` 同理），缺了运行正常但 typecheck 报 TS2339；示例的 `assert()` 不做类型收窄，`assert(x !== undefined, …)` 之后 TS 仍认为可能 undefined（TS18048），需要收窄的地方用显式 `if (x === undefined) throw …`。

两处随机会话 id 写成 `<session-id>`，项目 slug 里的用户名随机器而变，其余逐字节取自实跑： （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

```text
runtime = node v26.13.1

…（S1～S8 八段实测，逐字见第 3～8 节；本节不重复贴）

遥测后端 shutdown() 被协调器 await：1 次

SESSION_DEMO_OK
```

## 10 文件与验证

```text
D06-dsh-session-demo/
├── package.json          # 依赖与脚本（Node / Bun 双运行时 + test / test:bun）
├── pnpm-workspace.yaml   # pnpm 11 设置：allowBuilds / minimumReleaseAge，不声明 packages
├── tsconfig.json         # 只做类型检查，不产出 JS；与 dsh-agent-loop-demo 逐字相同
├── .gitignore            # node_modules/ + .dsh-home/
├── cordis.yml            # []：根配置留空，装配全部来自 patch 清单
├── cordis.patch.yml      # 十七行最小树
├── fixtures/
│   └── session-v0.jsonl  # v0 物理日志样本（27 行 = header + 26 事件，无 cwd）
└── src/
    ├── index.ts            # 八场景主程序：boot() + 播种 + S1～S8
    ├── harness.ts          # 装配入口（DSH_HOME 固定在示例内）+ 共用断言
    ├── session-format-chain.ts # 纯函数：逐级迁移 / 一次编排 / 直方图
    ├── scenarios/
    │   ├── format-migration.ts      # S7 场景与报告（+ .test.ts：验收1 / 1b）
    │   └── telemetry.ts             # S8 场景与报告（+ .test.ts：验收2）
    └── plugins/
        ├── word-count.ts       # 最小工具插件（与 tool-pipeline-demo 同一套实现，本篇加了锚点注释）
        ├── scripted-adapter.ts # 脚本化适配器（与 agent-loop-demo 同一套实现，本篇加了锚点注释）
        └── memory-telemetry.ts # 最小 SessionTelemetryBackend（内存实现）
```

`.dsh-home/` 固定落在本示例目录内（`harness.ts` 在 boot 之前设 `DSH_HOME`），不读也不写用户主目录；`fixtures/` 是仓库内样本，测试与 `pnpm start` 用的是同一份。验证即「运行」节的同一套命令：清空 `.dsh-home` 后 `pnpm start` 末行 `SESSION_DEMO_OK`，Bun 版除 runtime 标识与会话 id 外逐行相同；`.dsh-home` 里出现的东西随时可删。

验收钉住的数字：

| 验收 | 测试名 | 钉住什么 |
|---|---|---|
| 验收1 | `迁移链 v0→v1→v2→v3→v4：每级版本号与事件数 26 → 26 → 16 → 17 → 17` | 四级 `eventsBefore/After`、v4 的 `tool` 角色、与官方一次编排逐条相同 |
| 验收1b | `当前 session 服务打开 v0 样本：读 17 条 v4 事件，写访问才发布 session.v4.jsonl` | `formatStatus` 两态、17 条事件的 `type:seq` 序列、原件字节不变 |
| 验收2 | `session-telemetry：一个 turn 出 17 条 ledger 记录 + 1 条 ops shutdown，字段齐全` | ledger 数 = 事件数、字段完整性、`info` 严重级别、`flush()`≥1、`shutdown()`=1 |

## 11 延伸阅读

- 事件流与投影的服务实现：`sources/deepseek-harness/packages/core/session-store/src/index.ts`（`flush` 在 757 行）、`core/session/src/index.ts`（事件类型与校验）、`core/agent/src/index.ts`（`resume` 在 205 行）。
- 迁移链的机制本体与四个迁移包：[`sources/deepseek-harness/packages/session/session-format*/src/`](../../sources/deepseek-harness/packages/session)（`filename.ts`、`types.ts`、各 `migration.ts`）。
- 遥测接缝与协调器：[`sources/deepseek-harness/packages/session/session-telemetry/src/`](../../sources/deepseek-harness/packages/session/session-telemetry)（`index.ts`、`coordinator.ts`）。
- 装配哲学（`boot()`、patch 层、root 树不落盘）：[dsh-boot-demo](../D01-dsh-boot-demo/README.md)。

## 12 本篇不覆盖

- **脱敏规则**：`session-telemetry/record` 是 waterfall，本示例不挂任何监听器（原样外发）；规则怎么写、fail-closed 怎么生效，见 `sources/deepseek-harness/packages/session/session-telemetry/README.md#the-redact-waterfall`，本仓暂无示例演示。
- **官方 OTel 后端**（`session-telemetry-otel`，278 行）与 `otel` 导出：这里只用内存后端证明接缝形状；真实上报（endpoint / 字节上限 / 关停 watchdog / `feedback-only` 授权）见 [dsh-perf-metrics-demo](../D16-dsh-perf-metrics-demo/README.md) 的对照。
- **`capture: 'on-demand'`**：本示例是 `live`；按需回放（`captureSession(session, throughSeq)`）需要「反馈提交」这类授权入口，本仓没有对应示例。
- **fork 继承（seeded 会话）**：样本是非 seeded 会话（`inheritedEventCount = 0`、无 `session/end-seed` 标记），所以 `session.seed_length`、子会话 `subagent/catalog` 事实、继承前缀裁剪都没被触发；fork 本身见 [dsh-subagent-demo](../D10-dsh-subagent-demo/README.md)。
- **zstd 下的迁移**：本示例 `compression: none` 是为了肉眼可读；默认 zstd 时有「首帧只放 header」的额外约束（`session-persistence-jsonl/src/index.ts:76-80`）。
- **迁移的拒绝路径**：`SessionFormatUnsupportedMigrationError` 有一整套触发条件（surface 出现在首个 step 之前、未知事件类型、外来 delivery 标记、子会话 catalog 冲突……），上游用 `released-v0-real-shapes.jsonl` 这类冻结样本逐条钉住；本示例只演示**成功**的一条链。
- **写租约与崩溃恢复**：`session.lock`、torn tail 截断、跨进程写占用都没展开；见 `session-persistence-jsonl/tests/lease.*`。
- **搜索/FTS 面**：`session-query-sqlite` 这里只当「精确读 + 列表 + 标题 + 可见历史」用，`openAt: never` 不落索引；全文搜索与索引见 [dsh-chat-demo](../D15-dsh-chat-demo/README.md)。
- **真实模型调用**：全部场景走脚本化适配器，不发真实请求（`LLM_API_KEY` 在本示例里不存在）。

## 13 小结

会话日志是唯一事实来源：append-only、seq 从 0 连续、消息类事件必须声明 `surfaceOp`；`flush` 是唯一耐久性检查点，JSONL 按项目 slug / 会话 id 组织、首行头记录；`live` 与 `persisted` 是两个独立标志，列表 live-preferred；标题与模型可见历史都是同一条日志的投影（17 条折成 5 条）；resume 在原身份上重建并追加锚点——日志只增不减。格式是**代际**的：一代一个相邻迁移，链上条数可以增减（26 → 16 → 17 → 17），终点必须过当前格式的全量校验，且迁移只读原件（读访问在内存里迁，写访问才发布后继代）。遥测是一条接缝三种实现：`emit` 入队、`flush` 提示、`shutdown` 排空——ledger 一条事件一条记录、`severity` 预映射、`sourceEvent` 不带 `data`，后端拿到的就是「将要外发」的样子。

上一篇：[D05 · dsh 的 agent 循环示例](../D05-dsh-agent-loop-demo/README.md) ｜ 下一篇：[D07 · dsh 的 trajectory 探针示例](../D07-dsh-trajectory-probe-demo/README.md)
