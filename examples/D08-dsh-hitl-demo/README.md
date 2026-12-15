# D08 · dsh 的人机协作示例（HITL）

**HITL = Human-in-the-Loop**（人在回路）：人的判断嵌进 agent 的运行过程，而不是事后看结果。上游 dsh 不用这个词，它把这族能力叫「人机协作」（`packages/interaction/`），本篇按上游叫法走，拆四个面：**审批**（`ctx.approval`）、**提问**（`ctx.userQuestions`）、**命令**（`ctx.commands`）、**清单**（`todo_write`），全部离线触发。

agent 循环不能是黑箱：模型要执行敏感操作时，人在哪里介入？判决如何被记录、回放、审计？六个场景把审批、提问、命令、清单四个面各走一遍，各留一段可复核的实测；术语（审计事件对 / 封闭结果词汇 / fail-closed）在 §1 展开。

![D08 · 人机协作：会话归属 → 审批判决链 · 提问 / 命令 / 清单](diagrams/hitl-interactions.svg)

交互版：[hitl-interactions.html](diagrams/hitl-interactions.html) · IR 源：[hitl-interactions.architecture.json](diagrams/hitl-interactions.architecture.json)

> **先跑起来**
>
> ```bash
> cd examples/D08-dsh-hitl-demo
> pnpm install
> pnpm start          # 打印 S1–S6 六段实测（首行 runtime = node v26.13.1），末行 HITL_OK
> ```
>
> **学完你能** —— 看懂 dsh 的四种人机协作面（审批 / 提问 / 命令 / 清单）各自挂在哪条缝上，能自己写出一个跑在真实 turn 里的审批请求，并解释它落下的那一对审计事件。
> **前置** —— 先读 [D05 · dsh 的 agent 循环示例](../D05-dsh-agent-loop-demo/README.md)（审批发生在 agent 循环的 turn 里）与 [D01 · dsh 的 boot 示例](../D01-dsh-boot-demo/README.md)（装配与清单）；本篇全部场景离线，**不需要 key**。

> **引用口径**：本文的 `文件:行号` 指本仓只读快照——dsh 侧 `sources/deepseek-harness`（dsh-v0.3.0-rc.2），cordis 侧 `sources/cordis`（v4.0.0-rc.15）；本示例自身代码按 `src/**` 引用。升级依赖后行号会漂，一律按符号名找。

## 0 知识点清单

本篇 十三 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 审批结果词汇封闭为四个值：`unavailable` 是正常结果而不是错误（fail-closed） | 第 2 节 · `src/index.ts:106` |
| K2 | 审批必须在 open turn 内发起：审计事件对必须被 turn 包络，否则崩溃重载会留下垃圾记录 | 第 3 节 · `src/index.ts:149` |
| K3 | `never` 在服务自己的请求路径上判决，先于任何回答器（`prepend` 监听器也拦不住） | 第 3 节 · `src/index.ts:169` |
| K4 | 权限门的正路是 pre-execute 返回 `{ kind: 'ask' }`，管线自己消费审批缝 | 第 4 节 · `src/index.ts:185` |
| K5 | 管线把真实 `callId` 带进审批请求，审计对因此能与 `tool/call` 精确对账 | 第 4 节 · `src/index.ts:203` |
| K6 | 无 agent 的调用降级 deny：没有会话可审计、没有 UI 可路由，不静默放行 | 第 4 节 · `src/index.ts:227` |
| K7 | 提问走 waterfall，答案按问题 id 回声；与审批不同，它不要求 open turn | 第 5 节 · `src/index.ts:239` |
| K8 | 空问题批 fail-loud：`UserQuestionError` code `EMPTY_QUESTIONS`，不静默返回空答案 | 第 5 节 · `src/index.ts:258` |
| K9 | 命令不经模型：`register` 返回解除句柄，`execute` 落 `command/run` + `command/done` | 第 6 节 · `src/index.ts:275` |
| K10 | 未注册的命令返回 `undefined` 而不是抛错——命令表是白名单，不是异常源 | 第 6 节 · `src/index.ts:292` |
| K11 | 清单是每 agent 会话的状态：无归属会话的调用明确拒绝，而不是静默 no-op | 第 7 节 · `src/index.ts:319` |
| K12 | `insideTurn()` 挂 `agent/turn-stopping`：此刻 turn 尚未 end、`turnOpen` 仍为 true | 第 9.1 节 · `src/index.ts:72` |
| K13 | 批接口是真实协议形状：`calls[].arguments` 是 JSON 字符串，`ToolCallId` 是品牌类型 | 第 4 节 · `src/tools.ts:45` |

## 1 机制：四个面，一条判决链

**考点** —— K1、K2、K12

四个面都在人和模型之间，方向与问题不同：

| 面 | 上游包 | 服务/工具 | 方向 | 回答的问题 |
|:---|:---|:---|:---|:---|
| 审批 | `interaction/user-approval` | `ctx.approval` | 人 → 模型 | 这个操作**允许吗**？ |
| 提问 | `interaction/user-questions` | `ctx.userQuestions` | 人 → 模型 | 这个决策**选哪个**？ |
| 命令 | `interaction/commands` | `ctx.commands` | 人 → 模型 | 用户直接**下达指令**（不经模型） |
| 清单 | `todo/tool-todo` | `todo_write`（经 `ctx.tools`） | 模型 → 人 | 模型**自报进度**给人看 |

前三个是上游认定的同一族（`ctx.approval` / `ctx.userQuestions` 是 **seam**、`ctx.commands` 是 **core**——这条 seam / core 的分界见 [C01 篇](../C01-cordis-seam-demo/README.md) §2），第四个是反方向的那一半：人能批准、能回答、能下令，模型能报进度，合起来才是完整一轮交换。

它们共用同一条宿主接缝，也**不齐整**——差异正是本篇要讲的：

- **都以 agent 会话为归属，没有归属就明确拒绝**：审批必须在 open turn 内发起，提问要求精确活实例、拒绝委派调用方，命令必须指定 agent，清单必须有 owning agent session。
- **落日志的方式不同**：审批落 `approval/asked` + `approval/decided` 一对审计事件，命令落 `command/run` + `command/done` 一对生命周期事件，清单落一次 `todo/write` 快照；**提问不落自己的事件**——回答器直接在 waterfall（洋葱模型见 [C03 篇](../C03-cordis-events-demo/README.md) §4）上应答即止（上游真实客户端路径里，迟到的回答会以 `user-question-reply` 用户消息回到会话，由 `userQuestions` 投影关闭问题）。

审批那一条链的封闭词汇只有四个值（`user-approval/src/types.ts:32`），五个调用方永远拿不到异常：

```ts
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
```

出处：`sources/deepseek-harness/packages/interaction/user-approval/src/types.ts:32`

`unavailable` 是正常结果而不是错误——没有回答器、回答器抛错，都收敛到它（fail-closed）。

### 1.1 把代码放进真实 turn

**考点** —— K12

审批必须在 turn 内发起（场景② 解释为什么），而脚本化适配器驱动的 turn 转瞬即逝——所以本篇用一个 `insideTurn()` 辅助函数把任意代码挂进一个真实 turn：挂点选 `agent/turn-stopping`（此刻 turn 尚未 end、`approvalState.turnOpen` 仍为 true）。辅助函数本体与它的三条操作纪律见 [§9 文件与验证](#9-文件与验证)；脚本化适配器（按 model 路由离线剧本的 `LlmAdapter`）见 [D05 篇](../D05-dsh-agent-loop-demo/README.md)。

## 2 场景① 审批词汇表：五种路径各走一遍（S1）

**考点** —— K1

**装配**——审批服务一行，`policy: ask` 表示判决交给 `approval/request` waterfall 的回答器组合：

```yaml
    # ── 人机协作四行 ──────────────────────────────────────────────────────
    # 审批服务：policy ask = 交给 approval/request waterfall 的回答器组合，
    # 无回答器时 fail-closed（unavailable）；会话内可用 setApprovalPolicy 覆盖。
    - id: user-approval
      name: '@deepseek-ai/dsh-user-approval'
      config:
        policy: ask
```

出处：`examples/D08-dsh-hitl-demo/cordis.patch.yml:40-46`

**驱动**——审批必须在 turn 内，整段塞进 `insideTurn()`。五种路径依次是：回答器批准、回答器拒绝、**没有回答器**、**回答器抛错**、回答器挂起 + `signal` abort 赢竞态：

```ts
  const outcomes = await insideTurn(agent, async () => {
    const seen: ApprovalOutcome[] = []
    // a) 回答器认领并批准
    const offAllow = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'allowed-once')
    seen.push(await ctx.approval.request({ agent, toolName: 'demo-tool', reason: '演示批准' }))
    offAllow()
    // b) 回答器认领并拒绝
    const offReject = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'rejected')
    seen.push(await ctx.approval.request({ agent, toolName: 'demo-tool', reason: '演示拒绝' }))
    offReject()
    // c) 没有回答器 → 兜底 unavailable（fail-closed，不是抛错）
    seen.push(await ctx.approval.request({ agent, toolName: 'demo-tool', reason: '无回答器' }))
    // d) 回答器抛错 → 问题被关闭为 unavailable，而不是把异常漏给调用方
    const offThrow = ctx.on('approval/request', () => { throw new Error('回答器崩溃') })
    seen.push(await ctx.approval.request({ agent, toolName: 'demo-tool', reason: '回答器抛错' }))
    offThrow()
    // e) 撤回：回答器挂起不答，signal abort 赢得竞态 → cancelled，迟到的回答被丢弃
    const controller = new AbortController()
    const offHang = ctx.on('approval/request', () => new Promise<ApprovalOutcome>(() => {}))
    const timer = setTimeout(() => controller.abort(), 20)
    seen.push(await ctx.approval.request({ agent, toolName: 'demo-tool', reason: '演示撤回', signal: controller.signal }))
    clearTimeout(timer)
    offHang()
    return seen
  })
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:113-137`（锚点 [K1] 在 :106）

**实测**：

```text
=== S1 审批 waterfall：四个结果 + fail-closed ===
五次请求的结果：allowed-once → rejected → unavailable → unavailable → cancelled
审计对：approval/asked × 5，approval/decided × 5
```

**机制**——每次 `request()` 先落 `approval/asked`、判决后落 `approval/decided`，同一 `id` 配对（`user-approval/src/index.ts:245-257`）：

```ts
    if (!this.approvalStateOf(session).turnOpen) {
      throw new Error(
        'approval.request() outside an open turn: the approval/asked + approval/decided audit pair '
        + 'must be turn-enclosed (a bare event between turns is crash-tail garbage on reload). '
        + 'Ask from inside the turn that needs the decision.',
      )
    }
    const id = brandString<ApprovalRequestId>(randomUUID())
    session.append('approval/asked', {
      id,
      toolName: req.toolName,
      ...req.callId !== undefined ? { callId: req.callId } : {},
      ...req.reason !== undefined ? { reason: req.reason } : {},
    })
    const outcome = await this.decide(req, session)
    session.append('approval/decided', { id, outcome })
```

出处：`sources/deepseek-harness/packages/interaction/user-approval/src/index.ts:245-260`

五次请求 = 五对审计事件，全落在会话日志里。第 3、4 条路径在调用侧**不可区分**：`unavailable` 同时表示「没人能答」和「答的人崩了」——这就是 fail-closed 的形状。

## 3 场景② turn 约束与 never 覆盖（S2）

**考点** —— K2、K3

**装配**——同场景①的那一行（`policy: ask`）。本场景用**会话级运行时覆盖**把 policy 切到 `never`：`setApprovalPolicy(agent.session, 'never')` 落一条 `approval/policy` 事件。上游 `never` 的语义是「从不询问」——每个审批请求一律判为 `rejected`（`user-approval/src/index.ts:64`），是最拒绝的一档策略。

**驱动**——先裸调一次（turn 外），再设 `never` 后带着「愿意批准」的回答器再请求一次：

```ts
  try {
    await ctx.approval.request({ agent, toolName: 'demo-tool' })
  } catch (error) {
    outsideError = (error as Error).message
  }
  console.log(`turn 外裸调：${preview(outsideError, 80)}`)
  assert(outsideError.includes('outside an open turn'), 'turn 外调用应当被拒绝')

  // 会话级覆盖落 approval/policy 事件。
  let policyEvents = 0
  const offPolicy = ctx.on('session/event', (session, event) => {
    if (String(session.id) === String(agent.id) && event.type === 'approval/policy') policyEvents += 1
  })
  // [K3] never 在服务自己的请求路径上先于任何回答器判决：注册顺序再靠前、
  // prepend 监听器也拦不住它——只有服务自己能保证「无论注册顺序都确定性拒绝」。
  setApprovalPolicy(agent.session, 'never')
  const offAllow = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'allowed-once')
  const outcome = await insideTurn(agent, () =>
    ctx.approval.request({ agent, toolName: 'demo-tool', reason: '回答器想批准' }))
  offAllow()
  offPolicy()
  console.log(`setApprovalPolicy('never') 后：结果=${outcome}（回答器在场也被拒），approval/policy 事件 × ${policyEvents}`)
  assert(outcome === 'rejected' && policyEvents === 1, 'never 策略应当先于回答器判决')
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:156-178`（锚点 [K3] 在 :169）

**实测**：

```text
=== S2 turn 约束 + never 策略覆盖 ===
turn 外裸调：approval.request() outside an open turn: the approval/asked + approval/decided …
setApprovalPolicy('never') 后：结果=rejected（回答器在场也被拒），approval/policy 事件 × 1
```

**机制**——两条硬约束都在服务自己的请求路径上，不靠调用方自觉：

- **turn 外裸调直接抛错**（`user-approval/src/index.ts:244-250`）：`approval/asked` 与 `approval/decided` 这对审计事件必须被 turn 包络，否则崩溃重载时会留下不完整的垃圾记录。
- **`never` 先于任何 waterfall 分发判决**（`user-approval/src/index.ts:296-301`）——源码注释把理由写死了：`prepend: true` 的监听器也会排在任何门禁监听器之前（prepend 的排序语义见 [C03 篇](../C03-cordis-events-demo/README.md) §5），所以「监听器形状的门禁」无法保证「无论注册顺序都确定性拒绝」，只有服务自己的请求路径能做到。

```ts
    // The 'never' policy is decided HERE, before any dispatch: a listener
    // registered with `prepend: true` after this service mounts would sit
    // ahead of any gate LISTENER, so a listener-shaped gate cannot keep the
    // documented promise that 'never' rejects deterministically regardless
    // of registration order — only the service's own request path can.
    if (this.effectivePolicy(session) === 'never') return 'rejected'
```

出处：`sources/deepseek-harness/packages/interaction/user-approval/src/index.ts:297-302`

## 4 场景③ pre-execute 的 ask：真实工具审批（S3）

**考点** —— K4、K5、K6、K13

**装配**——工具由 patch 清单声明（与 tool-pipeline-demo 同一份 word-count 插件）：

```yaml
    # 自写插件也走声明式：工具与脚本化适配器全程在位，随整树 dispose 回收。
    - id: word-count
      name: ./src/plugins/word-count.ts
```

出处：`examples/D08-dsh-hitl-demo/cordis.patch.yml:62-64`

**驱动**——权限门的正路是让 `tools/pre-execute` 返回 `{ kind: 'ask' }`，管线自动走审批缝：

```ts
  // [K4] 权限门的正路不是自己调 approval.request，而是让 tools/pre-execute 返回
  // { kind: 'ask' }：管线自己调 approval.request（带 callId），把四个结果一一映射为
  // allow / 三种带 ApprovalError 的 deny。
  const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'word_count') return { kind: 'ask', reason: 'word_count 需要人工批准' }
    return next()
  })
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:185-191`（锚点 [K4] 在 :185）

批准路径——审计对带 `callId`：

```ts
  // a) 批准：脚本化 turn 的第一步工具调用被放行，审计对带 callId。
  const allowHandle = await makeAgent('s3-allow', 's3a')
  const allowAudit = collectAudit(allowHandle.agent)
  const offAllow = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'allowed-once')
  allowHandle.agent.followup(userMsg('统计一下这段文本的词数'))
  await allowHandle.agent.whenIdle()
  offAllow()
  allowAudit.off()
  console.log(`批准路径：decided=${allowAudit.decided[0]?.outcome}，callId 在审计里=${allowAudit.asked[0]?.callId !== undefined}`)
  assert(allowAudit.decided[0]?.outcome === 'allowed-once', '批准路径结果不符')
  // [K5] 管线把真实 callId 带进审批请求——审计对因此能与 tool/call 精确对账。
  assert(allowAudit.asked[0]?.callId !== undefined, '管线应当把真实 callId 带进审批')
  await allowHandle.dispose()
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:193-205`（锚点 [K5] 在 :203）

拒绝路径与无 agent 降级：

```ts
  // b) 拒绝：工具结果变成模型可见的拒绝原因，turn 照常收尾。
  const denyHandle = await makeAgent('s3-deny', 's3b')
  const denyAudit = collectAudit(denyHandle.agent)
  let denialText = ''
  const offResult = ctx.on('session/event', (session, event) => {
    if (String(session.id) !== String(denyHandle.agent.id) || event.type !== 'tool/result') return
    const message = (event.data as { message?: { content?: unknown } }).message
    denialText = blocksToText(message?.content)
  })
  const offReject = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'rejected')
  denyHandle.agent.followup(userMsg('统计一下这段文本的词数'))
  await denyHandle.agent.whenIdle()
  offReject()
  offResult()
  denyAudit.off()
  console.log(`拒绝路径：decided=${denyAudit.decided[0]?.outcome}，模型看到：${preview(denialText, 80)}`)
  assert(denyAudit.decided[0]?.outcome === 'rejected', '拒绝路径结果不符')
  assert(denialText.includes('rejected'), '拒绝原因应当传给模型')
  await denyHandle.dispose()

  // [K6] 无 agent 的调用也要求审批 → 没有会话可审计、没有 UI 可路由 → 降级 deny。
  const orphan = await callTool(ctx, 'word_count', { text: 'no agent here' })
  console.log(`无 agent 降级：isError=${orphan.isError}，${preview(orphan.content, 80)}`)
  assert(orphan.isError && orphan.content.includes('no agent'), '无 agent 的 ask 应当降级拒绝')
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:207-230`（锚点 [K6] 在 :227）

**实测**：

```text
=== S3 真实 turn 内的工具审批 ===
批准路径：decided=allowed-once，callId 在审计里=true
拒绝路径：decided=rejected，模型看到：Error: the user rejected tool "word_count"
无 agent 降级：isError=true，Error: tool "word_count" requires approval, but the call has no agent to route …
```

**机制**——管线收到 `ask` 后自己消费审批服务（`core/tools/src/pipeline.ts:440-480`）：`ctx.get('approval')` 机会性取服务 → 带**真实 `callId`** 调 `request()` → 四个结果一一映射：

```ts
    if (exec.agent === undefined) {
      return {
        decision: approvalDenial(`tool "${exec.name}" requires approval, but the call has no agent to route it through`, APPROVAL_UNAVAILABLE),
        approvalCancelled: false,
      }
    }
    const outcome = await approval.request({
      agent: exec.agent,
      toolName: exec.name,
      callId: exec.callId,
      ...ask.reason !== undefined ? { reason: ask.reason } : {},
      ...ask.displayReason !== undefined ? { displayReason: ask.displayReason } : {},
      signal: exec.signal,
    })
    switch (outcome) {
      case 'allowed-once': return { decision: { kind: 'allow' }, approvalCancelled: false }
      case 'rejected': return {
        decision: approvalDenial(`the user rejected tool "${exec.name}"`, APPROVAL_REJECTED),
        approvalCancelled: false,
      }
      case 'cancelled': return {
        decision: approvalDenial(`approval for tool "${exec.name}" was cancelled`, APPROVAL_CANCELLED),
        approvalCancelled: true,
      }
      case 'unavailable': return {
        decision: approvalDenial(`tool "${exec.name}" requires approval, but no approval channel is available`, APPROVAL_UNAVAILABLE),
        approvalCancelled: false,
      }
```

出处：`sources/deepseek-harness/packages/core/tools/src/pipeline.ts:579-606`

`allowed-once` 放行；其余三个变成带 `ApprovalError`（`APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE`）的 deny，拒绝原因作为工具结果传给模型——所以拒绝不是崩溃，turn 照常收尾走回答步。两条降级也在同一函数里：没装配 approval 服务、或调用没有 agent → 一律降级 deny。

这也是三个场景的对照点：S3 的审计事件带 `callId`（锚点 [K5] 在 `src/index.ts:203`），能和 `tool/call` 精确对账；S1 自己裸调 `request()` 没有这个字段。场景里用的 `callTool` 是本示例的封装，批接口的协议形状见锚点 [K13]（`src/tools.ts:45`）。

## 5 场景④ 结构化提问（S4）

**考点** —— K7、K8

**装配**：

```yaml
    # 结构化提问：userQuestions.ask() → user-questions/request waterfall。
    - id: user-questions
      name: '@deepseek-ai/dsh-user-questions'
```

出处：`examples/D08-dsh-hitl-demo/cordis.patch.yml:48-50`

**驱动**——回答器监听 `user-questions/request`，返回 `{ answers }` 即认领（`next()` 交给下一个回答器）；另测空问题批：

```ts
  // [K7] 提问走 waterfall，答案按问题 id 回声；与审批不同，它不要求 open turn，
  // 但要求 agent 是注册表里的精确活实例。
  const offAnswer = ctx.on('user-questions/request', async (request) => ({
    answers: request.questions.map(q => ({ id: q.id, selected: [q.options?.[0]?.label ?? ''] })),
  }))
  const answer = await ctx.userQuestions.ask({
    agent,
    questions: [{
      id: 'scope',
      question: '本次演示允许哪种访问？',
      header: '访问范围',
      options: [{ label: '只读' }, { label: '读写' }],
    }],
  })
  offAnswer()
  console.log(`回答：${JSON.stringify(answer.answers)}`)
  assert(answer.answers[0]?.id === 'scope' && answer.answers[0]?.selected[0] === '只读', '回答未按问题 id 回声')

  let emptyCode = ''
  // [K8] 空问题批 fail-loud：抛 UserQuestionError（code=EMPTY_QUESTIONS），
  // 而不是当作「没有问题」静默返回空答案。
  try {
    await ctx.userQuestions.ask({ agent, questions: [] })
  } catch (error) {
    emptyCode = (error as { code?: string }).code ?? ''
  }
  console.log(`空问题批：UserQuestionError code=${emptyCode}`)
  assert(emptyCode === 'EMPTY_QUESTIONS', '空问题批应当报 EMPTY_QUESTIONS')
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:239-266`（锚点 [K7] 在 :239）

**实测**：

```text
=== S4 userQuestions.ask ===
回答：[{"id":"scope","selected":["只读"]}]
空问题批：UserQuestionError code=EMPTY_QUESTIONS
```

**机制**——与审批不同，提问**不要求 open turn**，但要求 agent 是注册表里的精确活实例，并对 subagent 身份的委派调用方直接说不：

- 空问题批 → `UserQuestionError` code `EMPTY_QUESTIONS`（`user-questions/src/index.ts:296`）；
- agent 不在注册表里 → `CALLER_NOT_LIVE`（`:142`）；
- 调用方本身是被别的 agent 拥有的 subagent → `DELEGATED_CALLER`（`:148`），错误信息直接给出替代方案：把未决问题写进子 agent 的最终结果。

## 6 场景⑤ 自定义斜杠命令（S5）

**考点** —— K9、K10

**装配**：

```yaml
    # 斜杠命令注册表：register / list / execute，生命周期落 command/run + command/done。
    - id: commands
      name: '@deepseek-ai/dsh-commands'
```

出处：`examples/D08-dsh-hitl-demo/cordis.patch.yml:52-54`

**驱动**——注册一个命令，看它是否可见、执行后的生命周期事件、以及未注册名字的行为：

```ts
  // [K9] 命令不经模型：register 返回解除句柄，execute 落 command/run + command/done，
  // handler 直接对接收 agent 执行。
  const offCommand = ctx.commands.register({
    name: 'lab-note',
    description: '把一句话记进演示日志',
    handler: invocation => ({ kind: 'success', text: `已记录：${invocation.rawInput.trim()}` }),
  })
  const names = ctx.commands.list(agent).map(command => command.name)
  console.log(`lab-note 可见：${names.includes('lab-note')}`)
  assert(names.includes('lab-note'), '自定义命令未出现在 list 里')

  const lifecycle: string[] = []
  const offEvent = ctx.on('session/event', (session, event) => {
    if (String(session.id) !== String(agent.id)) return
    if (event.type === 'command/run' || event.type === 'command/done') lifecycle.push(event.type)
  })
  const execution = await ctx.commands.execute(agent, '/lab-note 双运行时一致', [], new AbortController().signal)
  // [K10] 未注册的名字返回 undefined 而不是抛错——命令表是白名单，不是异常源。
  const unknown = await ctx.commands.execute(agent, '/nope', [], new AbortController().signal)
  offEvent()
  offCommand()
  console.log(`execute 结果：kind=${execution?.result.kind}，text=${execution?.result.kind === 'success' ? execution.result.text : '?'}`)
  console.log(`生命周期事件：${lifecycle.join(' → ')}；未注册命令返回 ${unknown === undefined ? 'undefined' : '意外值'}`)
  assert(execution?.result.kind === 'success', '命令执行应当成功')
  assert(lifecycle.join(',') === 'command/run,command/done', '命令生命周期事件不完整')
  assert(unknown === undefined, '未注册命令应当返回 undefined')
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:275-300`（锚点 [K9] 在 :275）

**实测**：

```text
=== S5 commands.register + execute ===
lab-note 可见：true
execute 结果：kind=success，text=已记录：双运行时一致
生命周期事件：command/run → command/done；未注册命令返回 undefined
```

**机制**——`commands.register({ name, description, handler })` 返回解除句柄；`execute(agent, '/lab-note …', [], signal)` 先落 `command/run`、handler 结算后落 `command/done`（同一 `commandId` 配对）。命令**不经模型**：handler 直接对接收 agent 执行。未注册的名字返回 `undefined` 而不是抛错。

## 7 场景⑥ todo_write（S6）

**考点** —— K11

**装配**——`allowParallelInProgress` 是 **required** 配置，缺了装配直接失败：

```yaml
    # todo_write 工具 + todos 投影。allowParallelInProgress 是 required 配置。
    - id: tool-todo
      name: '@deepseek-ai/dsh-tool-todo'
      config:
        allowParallelInProgress: true
```

出处：`examples/D08-dsh-hitl-demo/cordis.patch.yml:56-60`

**驱动**——有 agent / 无 agent 各调一次：

```ts
  const todos = [
    { content: '读源码', status: 'completed' },
    { content: '写示例', status: 'in_progress' },
    { content: '双运行时验证', status: 'pending' },
  ]
  const written = await callTool(ctx, 'todo_write', { todos }, agent)
  const counts = (written.value as { counts?: { pending: number; inProgress: number; completed: number } })?.counts
  console.log(`有 agent：isError=${written.isError}，${written.content}`)
  assert(!written.isError && counts?.pending === 1 && counts?.inProgress === 1 && counts?.completed === 1, 'todo counts 不符')

  // [K11] 清单是"每 agent 会话"的状态：没有归属会话的调用被拒绝，而不是静默 no-op。
  const orphan = await callTool(ctx, 'todo_write', { todos })
  console.log(`无 agent：isError=${orphan.isError}，${preview(orphan.content, 80)}`)
  assert(orphan.isError && orphan.content.includes('owning agent session'), '无 agent 的 todo_write 应当被拒绝')
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:309-322`（锚点 [K11] 在 :319）

**实测**：

```text
=== S6 todo_write ===
有 agent：isError=false，Updated todo list: 1 pending, 1 in progress, 1 completed.
无 agent：isError=true，Error: todo_write requires an owning agent session
```

**机制**——清单是「每 agent 会话」的状态：工具把整份清单落成 `todo/write` 事件、返回 `counts` 汇总；`todos` 投影在下一个 `turn/start` 清零（`turn/end` 保留完成的清单可见，`todo/tool-todo/src/index.ts:120-130`）。没有归属 agent 的调用被明确拒绝（`todo_write requires an owning agent session`，`:198`），而不是静默 no-op。

## 8 运行

根配置留空，装配全部来自 patch 清单（与 [dsh-boot-demo](../D01-dsh-boot-demo/README.md) 同一套装配哲学）；入口是官方 `boot()`：

```ts
const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

const ctx = await boot(
  'dsh-hitl-demo', CONFIG,
  loadOverlayPatches('dsh-hitl-demo', PATCH),
  undefined, BASE_URL,
)
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:41-48`

```bash
cd examples/D08-dsh-hitl-demo
pnpm install             # @deepseek-ai/* 依赖（含自动安装的 peer）
#
pnpm start               # Node：六场景全离线，末行 HITL_OK
pnpm run start:bun       # Bun：不挂 ptc/subprocess，无需任何补丁，正文逐行一致
#
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
```

完整装配见 [cordis.patch.yml](cordis.patch.yml)：**九行底座**（timer / system-prompt / tools / tool-registry-native / session / session-projection / agent / llm / agent-loop）+ **四行交互面**（第 2～7 节逐行给出）+ **两行自写插件**（见 §9），共十五行。依赖链：三个交互面注入 `sessionProjections`（底座已有），tool-todo 另注入 `tools`，commands 无额外依赖。

一个类型层面的细节：`ctx.approval` / `ctx.userQuestions` / `ctx.commands` 的 Context 增补分别来自三个包，`import type {} from '…'` 不能省（`src/index.ts:27-28` 就是这么写的）。

实测输出 = 下面的首行与末行 + 第 2～7 节的六段实测；Node 26.13.1 与 Bun 1.4.5 逐行一致（仅首行 runtime 标识不同）： （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

```text
runtime = node v26.13.1
……
HITL_OK
```

## 9 文件与验证

```text
D08-dsh-hitl-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 依赖、双运行时脚本；tsconfig 与 agent-loop 示例逐字相同
├── cordis.yml            # []：根配置留空
├── cordis.patch.yml      # 十五行最小树：九行底座 + 四行人机协作 + 两行自写插件
└── src/
    ├── index.ts          # 六场景主程序：boot() + insideTurn() + collectAudit() + 四个交互面
    ├── tools.ts          # callTool / executeTool：批接口 → 单次调用；blocksToText / preview
    └── plugins/
        ├── word-count.ts       # 最小工具插件（与 agent-loop-demo 逐字相同）
        └── scripted-adapter.ts # 脚本化适配器（与 agent-loop-demo 同源，两条路由版）
```

`word-count.ts` 与 [agent-loop 示例](../D05-dsh-agent-loop-demo/README.md) 的同名文件逐字相同，`scripted-adapter.ts` 是它的两条路由版（少了 `fail` 路由）；`tools.ts` 是本示例独有封装：`ctx.tools.execute()` 的批协议是模型原始形状，`callTool()` 把它压成一次调用的结果。

验证：`pnpm start` 打印 S1～S6 六段、末行 `HITL_OK`，与第 2～7 节实测一致；`pnpm run start:bun` 除首行 runtime 标识外逐行相同；`pnpm run typecheck` 无输出、退出码 0。

示例不依赖任何环境变量、端口或外部服务，安装完即可离线跑通（Node ≥22.18 / Bun ≥1.4.5）。

### 9.1 `insideTurn()`：把任意代码放进一个真实 turn

`insideTurn()` 挂 `agent/turn-stopping` 把 `fn` 塞进下一个真实 turn（动机见 §1.1；源码在 `src/index.ts`）：

```ts
/**
 * 在一个真实 turn 内部执行 fn。挂点选 agent/turn-stopping：此刻 turn 尚未 end
 * （approvalState 投影的 turnOpen 仍为 true），serial 事件会等异步监听完成。
 * 审批必须 turn 内发起——这是 S2 要演示的硬约束。
 */
// [K12] 挂点选 agent/turn-stopping：此刻 turn 尚未 end、approvalState.turnOpen 仍为
// true，serial 事件会等异步监听完成——审批必须 turn 内发起。
async function insideTurn<T>(agent: Agent, fn: () => Promise<T>): Promise<T> {
  let result: T | undefined
  let failure: unknown
  const off = ctx.on('agent/turn-stopping', async (payload) => {
    if (payload.agent !== agent) return
    off()
    try {
      result = await fn()
    } catch (error) {
      failure = error
    }
  })
  agent.followup(userMsg('跑一个 turn，供人机协作演示'))
  await agent.whenIdle()
  if (failure !== undefined) throw failure
  if (result === undefined) throw new Error('turn-stopping 未触发，fn 没有执行')
  return result
}
```

出处：`examples/D08-dsh-hitl-demo/src/index.ts:67-91`（锚点 [K12] 在 :72）

三条操作纪律：

- **`off()` 必须手动解除**：挂在根 ctx 上的 waterfall 监听器不随插件 fiber 销毁，`insideTurn()` 用完即解除——否则 S1 的回答器会泄漏到 S3。
- **插件 apply 里的注册随 fiber 回收**：`scripted-adapter` 里 `ctx.llm.registerAdapter(['lab-scripted'], new ScriptedAdapter())` 内部走 `ctx.effect`（注册即返回 dispose 的形状见 [C02 篇](../C02-cordis-fiber-demo/README.md) §1），fiber 销毁时路由自动回收——不需要手动 release。两种处置不同。
- **每个场景用不同 model id**（`s1`…`s6`、`s3a` / `s3b`）：脚本化适配器按 model 路由剧本，step 计数互不串扰。

## 10 延伸阅读

- 上游四个面的完整实现：`sources/deepseek-harness/packages/interaction/{user-approval,user-questions,commands}/`、`packages/todo/tool-todo/`；审批缝如何被管线消费见 `packages/core/tools/src/pipeline.ts` 的 `serviceAsk()`。
- 审计事件怎么持久化与回放：[D06 篇](../D06-dsh-session-demo/README.md)；pre/post-execute 与 guard 的完整管线：[D02 篇](../D02-dsh-tool-pipeline-demo/README.md)。

## 11 本篇不覆盖

- **guard 组的策略**（`timeout-policy`、`repeat-tool-reminder`、单调 guard）：[D14 篇](../D14-dsh-guardrail-demo/README.md)。
- **命令全集与 plan-mode**：[D15 篇](../D15-dsh-chat-demo/README.md) 的 commands / scenarios。
- **审批的远端通道**（Web / ACP 侧的人机交互）：读 `packages/api/gateway` 与 `packages/interaction/**`。
- **提问与 todo 的 UI**：本篇只演服务侧的决定与记录。

## 12 小结

- 审批 = turn 内审计事件对（`approval/asked` + `approval/decided`）+ 封闭结果词汇 + fail-closed 判决链；`unavailable` 是正常结果，不是异常。`never` 策略在服务请求路径上先于任何回答器判决，`prepend` 监听器也拦不住。
- 权限门的正路是 pre-execute 返回 `{ kind: 'ask' }`，管线自动带 `callId` 走审批缝，并把拒绝原因转成模型可见的工具结果。
- 提问、命令、清单是另外三个独立面：结构化回答（回答器直接在 waterfall 上应答，不落自己的审计事件）、不经模型的指令、每会话进度清单。
- 无 agent 的调用一律明确拒绝（审批降级 deny、todo 报错），不静默 no-op。

上一篇：[D07 · dsh 的 trajectory 探针示例](../D07-dsh-trajectory-probe-demo/README.md) ｜ 下一篇：[D09 · dsh 的执行边界示例](../D09-dsh-sandbox-demo/README.md)
