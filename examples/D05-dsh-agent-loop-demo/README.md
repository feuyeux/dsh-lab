# D05 · dsh 的 agent 循环示例

dsh（DeepSeek Harness）的 agent 循环由 `dsh-agent-loop` 独占驱动：宿主只做两件事——往 inbox 塞消息、听事件——turn/step 推进、工具执行、历史装配全部归 driver。本示例演示**不写循环**的前提下能做的四类干预（观察、续跑、排队、取消），以及生命周期与请求缝上的五个 agent 事件（created / pre-step / request / request-error / disposed）。全部场景离线、不需要 key。

但这里有个先有鸡还是先有蛋的难题：观察点大多只在「真的跑过一个 turn」之后才有内容，而真实 turn 需要模型回答。本示例的答案是**脚本化 LlmAdapter**——在模型接缝（seam，即可替换接口的边界）上注册一个按剧本产出 StreamChunk 的适配器：对 driver 来说它就是一个模型，只是回答来自预写好的剧本，于是每个干预点都能离线真实触发。word-count 工具与脚本化适配器都声明在 `cordis.patch.yml` 里，代码里没有一处 `ctx.plugin()`。

> **先跑起来**
>
> ```bash
> cd examples/D05-dsh-agent-loop-demo
> pnpm install
> pnpm start          # 打印 S1–S6 六段：turn/step 推进、steer、inbox、取消 + 跑 5 条断言
> ```
>
> 出处：`examples/D05-dsh-agent-loop-demo/package.json:10`（`start` 脚本）
>
> **学完你能** —— 在 agent 循环的五个事件上装观察者，并用 steer 在运行中改一轮对话的方向。
> **前置** —— D01、D04（装配与模型接缝）有帮助，但没读也不影响：第 0 节补了术语。全程离线，不需要 key。

![D05 · Agent 循环干预：只往 inbox 塞消息，推进归 dsh-agent-loop](diagrams/agent-loop-inbox.svg)

交互版：[agent-loop-inbox.html](diagrams/agent-loop-inbox.html) · IR 源：[agent-loop-inbox.architecture.json](diagrams/agent-loop-inbox.architecture.json)

读图指引：上排是装配与 S1～S3，下排 S4～S6 按序走到 AGENT_LOOP_OK；每段的运行原理见对应场景节的分图。

> **口径**：`文件:行号` 指向本仓只读的 dsh 上游快照 `sources/deepseek-harness/packages/`（`@deepseek-ai/*` 0.3.0-rc.2、`@deepseek-ai/cordis` 4.2.0），不是本示例的 `src/`；示例安装的 npm 包与快照同版本、同声明。示例本身双运行时实跑（版本见「运行」节），正文逐行一致（首行 runtime 标识除外）；会话 id 每次运行随机（`agent-loop-<场景>-<base36>`），实测块里按 `<…>` 归一化。正文代码块均为节选（省略日志与断言细节），每块之后以仓库根起的全路径标注出处行号，完整实现见 `src/index.ts`。

## 0 背景与术语

| 术语 | 含义 |
|---|---|
| **driver**（`dsh-agent-loop`） | 循环的唯一执行者：推进 turn/step、执行工具、装配历史。「不写循环」指的就是宿主不重复它的工作。 |
| **agent** | 一条被驱动的会话：有 id、状态（`idle` / `running`）和 inbox。 |
| **session** | 会话日志，是一串类型化事件：turn/step 边界、工具调用、助手消息都落在这里。 |
| **turn / step** | turn 是一次「被唤醒到循环停止」的完整推进；step 是 turn 内的一轮（一次模型请求 + 它产出的工具批）。 |
| **inbox** | agent 的待办消息队列，分 `next-turn` / `next-step` 两条通道；它是持久待办，不是回调、不是即时调用。 |
| **seam（缝）** | 两侧只共享契约、实现可替换的边界。本篇最关键的是**模型接缝**：`LlmAdapter` 接口 + `ctx.llm.registerAdapter()`，真实网关与脚本化剧本都从这里接入。 |

宿主不写循环，能调的就是 `agent` 实例上的这几个 API——`agents.create()` 返回后即有，消息参数都是 `userMsg()` 辅助函数造好的标准用户消息：

| agent API | 一句话说明 | 首次登场 |
|---|---|---|
| `followup(msg)` | 把消息排进 next-turn 队列**并唤醒**循环——让它跑起一个完整的新 turn | S1 |
| `steer(msg)` | 排进 next-step 队列并唤醒——瞄准的是当前 turn 的下一步 | S2 |
| `inject(msg)` | 排进 next-step 队列但**不唤醒**——等下次自然边界再消费 | S3 |
| `send(msg, channel, wakeup)` | 上面三个都是它的显式包装：进哪条通道、唤不唤醒直接写明 | S3 |
| `cancel(cause, opts?)` | 中止在途工作；默认顺带清空 inbox，`{ keepInbox: true }` 只中止不清 | S4 |
| `inbox` | 待办队列视图：`nextTurn` / `nextStep` 两个数组，外加 `clear()` | S3 |
| `status` | 当前状态，只有 `idle` / `running` 两个值 | S3 |
| `whenIdle()` | 返回一个 promise，等 agent 收敛回 `idle`——每段场景的收尾都靠它 | S1 |

装配层是 cordis（插件框架）：服务与插件都是树上的节点，全部在 `cordis.patch.yml` 里声明，`boot()` 一次建起整棵树——[D01 篇](../D01-dsh-boot-demo/README.md) 讲装配，[D02 篇](../D02-dsh-tool-pipeline-demo/README.md) 讲工具管线，[D04 篇](../D04-dsh-llm-adapter-demo/README.md) 讲模型接缝。

## 0.1 知识点清单

本篇 十二 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | turn/step 边界是会话日志里的真实事件：driver 写日志，观察者只负责挑出来排好 | 第 3 节 · `src/index.ts:74` |
| K2 | turn-stopping 是唯一的 steer 续跑窗口，别的时机 steer 只是普通入队 | 第 4 节 · `src/index.ts:103` |
| K3 | inbox 三条通道是同一 send 的三种包装：`wakeup=false` 只入队不唤醒 | 第 5 节 · `src/index.ts:127` |
| K4 | cancel 在空闲态幂等：默认清空 inbox，`keepInbox` 只中止不清 | 第 6 节 · `src/index.ts:148` |
| K5 | 在途取消是真中止：cause 沿 signal 下传，turn 收尾如实记成 `aborted` | 第 6 节 · `src/index.ts:182` |
| K6 | `agent/status` 只传 `status`，融合分发器注入 `agent`，subject 与 scope 不分叉 | 第 7 节 · `src/index.ts:197` |
| K7 | 五个 agent 事件各有模式：`created` 是 serial，其余是 waterfall / emit | 第 8 节 · `src/index.ts:224` |
| K8 | 根 ctx 上的监听器不随 agent dispose 销毁，必须拿 off 句柄手动解除 | 第 8 节 · `src/index.ts:299` |
| K9 | 自写插件走 patch 清单声明，`registerAdapter` 随 fiber 自动回收 | 第 2 节 · `src/plugins/scripted-adapter.ts:88` |
| K10 | 脚本化适配器只实现 `stream()`，产出原始 StreamChunk 协议 | 第 2 节 · `src/plugins/scripted-adapter.ts:36` |
| K11 | hang 路由尊重 `options.signal`，在途取消才有一条真路径可打 | 第 6 节 · `src/plugins/scripted-adapter.ts:43` |
| K12 | 模型路由走 `agentOptions`，`meta` 只接受 `{ cwd }` | 第 3 节 · `src/index.ts:52` |

## 1 机制：干预点只有四类

不写循环，宿主能碰循环的地方就只有四类缝：

| 类别 | SEAM | 语义 |
|---|---|---|
| **观察** | `session/event`、`agent/status`、五个 agent 事件 | turn/step 边界、工具调用、助手消息、状态迁移 |
| **续跑** | `agent/turn-stopping` 时 `steer()` | 在 turn 即将结束的检查点往 next-step 塞消息，循环再走一步 |
| **排队** | `send()` / `followup()` / `inject()` | 三条 inbox 通道，唤醒与否可选；inbox 是持久待办，不是即时调用 |
| **取消** | `cancel()` | 空闲幂等，在途真实中止（`turn/end reason=aborted`） |

六段演示与四类干预的对应关系（也是本篇的路线图）：

| 段 | 干预类别 | 回答的问题 |
|---|---|---|
| S1（第 3 节） | 观察 | turn/step 边界在事件流里长什么样？ |
| S2（第 4 节） | 续跑 | turn 即将结束时怎样让它再走一步？ |
| S3（第 5 节） | 排队 | `followup` / `steer` / `inject` 三条通道差在哪？ |
| S4（第 6 节） | 取消 | 空闲与在途两种状态下 `cancel` 各发生什么？ |
| S5（第 7 节） | 观察 | 一个完整 turn 里 status 怎样迁移？ |
| S6（第 8 节） | 观察 | 五个 agent 事件一次演齐是什么样？ |

## 2 装配：九行底座 + 两个自写插件

**考点** —— K9、K10

根配置留空（`[]`），装配全部来自 patch 清单：九行底座（timer、system-prompt、tools、tool-registry-native、session、session-projection、agent、llm、agent-loop）与 [D02 篇](../D02-dsh-tool-pipeline-demo/README.md) 相同，再追加两个自写插件（清单末尾两行，缩进保持原样）：

```yaml
    # 自写插件也走声明式：工具与脚本化适配器全程在位，随整树 dispose 回收。
    - id: word-count
      name: ./src/plugins/word-count.ts

    - id: scripted-adapter
      name: ./src/plugins/scripted-adapter.ts
```

出处：`examples/D05-dsh-agent-loop-demo/cordis.patch.yml:45-50`

- **`agent-loop` 是 required 行**：它注册 `AgentFactory`，没有它 `agents.create()` 直接抛 `no agent factory registered`。
- **模型侧不挂任何真实 provider**：`scripted-adapter` 的 apply 里一句 `ctx.llm.registerAdapter(['lab-scripted'], new ScriptedAdapter())` 就把剧本路由挂上。剧本按 `options.model` 分路由：`s1`～`s6` 第 1 步产 `word_count` 工具调用、之后给最终文本；`hang` 挂起等取消信号；`fail` 抛 `RATE_LIMIT`（实现见 `src/plugins/scripted-adapter.ts`）。
- **配置态 agent 保持空表**：`agent` 行的 `config.agents: []`，本示例的 agent 全部由运行时 `agents.create()` 创建。

`registerAdapter()` 内部走 `ctx.effect`（`llm/llm/src/index.ts:416`，effect 体在 `:426`），fiber 销毁时路由自动回收——插件里不需要手动 release，整树 dispose 即清场。

脚本化适配器只实现一个方法 `stream()`，产出的是原始 StreamChunk 协议（`block-start → delta → block-end → usage → finish`）：

```ts
  // [K10] stream() 的契约是原始 StreamChunk 协议：block-start → delta → block-end →
  // usage → finish；对 driver 而言这就是一个模型，只是回答来自剧本。
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
```

出处：`examples/D05-dsh-agent-loop-demo/src/plugins/scripted-adapter.ts:36-38`（锚点 [K10] 在 :36）

```ts
export function apply(ctx: Context): void {

  // [K9] registerAdapter 内部是 ctx.effect：不需要手动 release，fiber 销毁即回收——
  // 自写插件也走 patch 清单声明，代码里没有一处 ctx.plugin()。
  ctx.llm.registerAdapter(['lab-scripted'], new ScriptedAdapter())
}
```

出处：`examples/D05-dsh-agent-loop-demo/src/plugins/scripted-adapter.ts:86-91`（锚点 [K9] 在 :88）

## 3 场景①：turn/step 边界是会话日志里的真实事件（S1）

**考点** —— K1、K12

![S1 · 一个脚本化 turn 的运行原理：边界事件全部落在会话日志](diagrams/s1-turn-steps.svg)

交互版：[s1-turn-steps.html](diagrams/s1-turn-steps.html) · IR 源：[s1-turn-steps.architecture.json](diagrams/s1-turn-steps.architecture.json)

**装配**——`word_count` 工具与 `s1` 路由的适配器已在位（第 2 节），这里只创建一个 agent；模型路由写在 `agentOptions` 里而不是 `meta`：

```ts
// [K12] 模型路由走 agentOptions，不在 meta 里：meta 只接受 { cwd }，
// provider/model 必须放 agentOptions，否则 agent 找不到脚本化适配器的路由。
const makeAgent = (tag: string, model: string) =>
  ctx.agents.create({
    sessionId: SessionId(`agent-loop-${tag}-${suffix}`),
    meta: { cwd: process.cwd() },
    // 模型路由走 agentOptions，不在 meta 里（meta 只接受 { cwd }）。
    agentOptions: { provider: 'lab-scripted', model },
  })
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:52-60`（锚点 [K12] 在 :52）

**驱动**——挂 `session/event` 收边界，`followup` 塞一条消息，`whenIdle` 等收敛；顺手把实测出的 step 数存进 `baselineSteps`，后面 S2 拿它做对照，不写死数字：

```ts
  const off = ctx.on('session/event', (session, event) => {
    if (String(session.id) !== String(agent.id)) return
    // [K1] turn/step 边界是会话日志里的真实事件：driver 把 turn/start、step/start、
    // step/end、turn/end 都写进 session/event，观察者只是把它们挑出来按序排好。
    if (['turn/start', 'turn/end', 'step/start', 'step/end'].includes(event.type)) boundaries.push(event.type)
    if (event.type === 'tool/call') toolCalls += 1
    if (event.type === 'assistant/message') assistantMessages += 1
  })
  agent.followup(userMsg('统计一下这段文本的词数'))
  await agent.whenIdle()
  off()
  console.log(`边界事件：${boundaries.join(' → ')}`)
  console.log(`tool/call × ${toolCalls}，assistant/message × ${assistantMessages}`)
  baselineSteps = boundaries.filter(t => t === 'step/start').length
  console.log(`step/start × ${baselineSteps}（工具步 + 回答步）`)
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:72-86`（锚点 [K1] 在 :74）

**实测**：

```text
=== S1 脚本化 turn：turn/step 边界 ===
边界事件：turn/start → step/start → step/end → step/start → step/end → turn/end
tool/call × 1，assistant/message × 2
step/start × 2（工具步 + 回答步）
```

出处：`examples/D05-dsh-agent-loop-demo/runtime/out-node.txt:3-6`（Node 实测）

**机制**——一个 turn 内 driver 先写 `step/start`、执行模型请求与工具批、写 `step/end`；工具步与回答步各一对，`turn/start` 与 `turn/end` 在最外（`core/agent-loop/src/agent.ts:360-407`）。`tool/call × 1` 是脚本第 1 步产出的那次 `word_count` 调用真被执行；`assistant/message × 2` 是两步各一条。

## 4 场景②：turn-stopping 时 steer，让 turn 续跑（S2）

**考点** —— K2

![S2 · steer 续跑的运行原理：turn-stopping 检查点后再检查一次 nextStep](diagrams/s2-steer-checkpoint.svg)

交互版：[s2-steer-checkpoint.html](diagrams/s2-steer-checkpoint.html) · IR 源：[s2-steer-checkpoint.architecture.json](diagrams/s2-steer-checkpoint.architecture.json)

**装配**——与 S1 相同的树，换 `s2` 路由。

**驱动**——在 `agent/turn-stopping` 上 `steer()` 一条消息；只注入一次（`steered` 标志），否则一个 turn 会无限续跑：

```ts
  const offEvent = ctx.on('session/event', (session, event) => {
    if (String(session.id) === String(agent.id) && event.type === 'step/start') steps += 1
  })
  // [K2] turn-stopping 是 turn 即将结束时的检查点（serial 事件，payload 由融合分发器注入 agent）：
  // 此刻 steer 会往 next-step 塞一条消息，driver 检查 inbox 非空 → 再走一个 step。
  // 续跑窗口只有这一个——别的时机 steer 只是普通入队。
  const offStopping = ctx.on('agent/turn-stopping', (payload) => {
    if (payload.agent !== agent || steered) return
    steered = true
    console.log(`turn ${payload.turn} 即将结束，steer 注入续跑消息`)
    agent.steer(userMsg('再补一句：这句话是 steer 注入的。'))
  })
  agent.followup(userMsg('说一句话'))
  await agent.whenIdle()
  offStopping()
  offEvent()
  console.log(`steer 触发：${steered}，本 turn 共 ${steps} 个 step（S1 无 steer 时实测 ${baselineSteps} 个）`)
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:100-116`（锚点 [K2] 在 :103）

**实测**：

```text
=== S2 turn-stopping 时 steer ===
turn 1 即将结束，steer 注入续跑消息
steer 触发：true，本 turn 共 3 个 step（S1 无 steer 时实测 2 个）
```

出处：`examples/D05-dsh-agent-loop-demo/runtime/out-node.txt:8-10`（Node 实测）

**机制**——step 结束后若 `turnEnds && inbox.nextStep.length === 0`，driver 先 serial 分发 `agent/turn-stopping`，**再检查一次** nextStep——steer 就是利用这个检查点让 turn 续跑。在别的时机 steer 只是普通入队。turn 收尾必写 `turn/end`（reason: completed / max-tokens / aborted / error），然后若 next-turn 还有待办，开下一个 turn。

## 5 场景③：三条 inbox 通道是同一 send 的三种包装（S3）

**考点** —— K3

![S3 · 完整 agent 生命周期：inject / steer / followup 各在哪一段被消费](diagrams/s3-inbox-channels.svg)

交互版：[s3-inbox-channels.html](diagrams/s3-inbox-channels.html) · IR 源：[s3-inbox-channels.architecture.json](diagrams/s3-inbox-channels.architecture.json)

读图：左列是 driver 推进一个 agent 的完整周期（时间向下），右列三个 API 横向对齐到它们真正起作用的段——`inject` 对齐 idle（只排队不唤醒）、`steer` 对齐 step 边界（下一步就消费）、`followup` 对齐 turn 收尾（在那里开新 turn）。

**装配**——`s3` 路由，不做模型调用（只观察 inbox 状态）。

**驱动**——`send(..., 'next-turn', false)` 只入队不唤醒；`inject` 同理但走 next-step；最后 `clear()`：

```ts
  console.log(`初始：next-turn ${agent.inbox.nextTurn.length} 条，next-step ${agent.inbox.nextStep.length} 条`)
  // [K3] inbox 三条通道是同一 send 的三种包装：followup=send(next-turn,true)、
  // steer=send(next-step,true)、inject=send(next-step,false)；wakeup=false 只入队不唤醒——
  // inbox 是持久化待办，不是即时调用。
  agent.send(userMsg('排队但不唤醒'), 'next-turn', false)
  console.log(`send(next-turn, wakeup=false) 后：next-turn ${agent.inbox.nextTurn.length} 条，status=${agent.status}`)
  assert(agent.inbox.nextTurn.length === 1 && agent.status === 'idle', 'wakeup=false 不应唤醒 driver')
  // inject = send(next-step, false)：同样只入队；steer = send(next-step, true) 会唤醒。
  agent.inject(userMsg('下一步边界再消费'))
  console.log(`inject 后：next-step ${agent.inbox.nextStep.length} 条，status=${agent.status}`)
  assert(agent.inbox.nextStep.length === 1 && agent.status === 'idle', 'inject 不应唤醒 driver')
  agent.inbox.clear()
  console.log(`clear 后：next-turn ${agent.inbox.nextTurn.length} 条，next-step ${agent.inbox.nextStep.length} 条`)
  assert(agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0, 'clear 未清空')
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:126-139`（锚点 [K3] 在 :127）

**实测**：

```text
=== S3 inbox 三通道：followup / steer / inject ===
初始：next-turn 0 条，next-step 0 条
send(next-turn, wakeup=false) 后：next-turn 1 条，status=idle
inject 后：next-step 1 条，status=idle
clear 后：next-turn 0 条，next-step 0 条
```

出处：`examples/D05-dsh-agent-loop-demo/runtime/out-node.txt:12-16`（Node 实测）

**机制**——三个 API 是同一 `send` 的包装（`core/agent-loop/src/agent.ts:171-190`）：

| API | 等价形式 | 语义 |
|---|---|---|
| `followup(msg)` | `send(msg, 'next-turn', true)` | 排队一个完整 turn 并唤醒 |
| `steer(msg)` | `send(msg, 'next-step', true)` | 在当前 turn 的下一步边界插入并唤醒 |
| `inject(msg)` | `send(msg, 'next-step', false)` | 只入队，等下次自然边界消费 |

## 6 场景④：取消——空闲幂等、keepInbox、在途真实中止（S4）

**考点** —— K4、K5、K11

![S4 · 取消的运行原理：空闲幂等清 inbox，在途沿 signal 真实中止](diagrams/s4-cancel-semantics.svg)

交互版：[s4-cancel-semantics.html](diagrams/s4-cancel-semantics.html) · IR 源：[s4-cancel-semantics.architecture.json](diagrams/s4-cancel-semantics.architecture.json)

**装配**——先 `s4` 路由验证 inbox 语义，再 `hang` 路由验证在途中止。`hang` 路由是脚本化适配器里唯一会挂起的一条——它尊重 `options.signal`，所以才有一条真的「请求进行中」可打：

```ts
    if (options.model === 'hang') {
      // [K11] 挂起路由：只开一个文本块，然后等取消信号——适配器契约要求尊重 signal，
      // 在途取消才有一个真实的「请求进行中」可打。
      yield { type: 'block-start', index: 0, blockType: 'text' }
```

出处：`examples/D05-dsh-agent-loop-demo/src/plugins/scripted-adapter.ts:42-45`（锚点 [K11] 在 :43）

**驱动**——分两半：前半在空闲态验证 cancel 的 inbox 语义（连按两次不报错、默认清空、`keepInbox` 保留）；后半切到 `hang` 路由验证在途中止——用 `agent/status` 等到 `running` 再 cancel（立刻 cancel 可能打在空闲态上，测不到在途路径）：

```ts
  // [K4] cancel 在空闲态幂等：连按两次不报错；默认先清空 inbox，keepInbox 只中止不清。
  agent.cancel({ kind: 'user' })
  agent.cancel({ kind: 'user' })
  console.log(`空闲时连续 cancel 不报错，status=${agent.status}`)
  agent.send(userMsg('会被默认取消清掉'), 'next-turn', false)
  agent.cancel({ kind: 'user' })
  console.log(`默认 cancel 清空 inbox：剩 ${agent.inbox.nextTurn.length} 条`)
  assert(agent.inbox.nextTurn.length === 0, '默认 cancel 应当清空 inbox')
  agent.send(userMsg('keepInbox 保留'), 'next-turn', false)
  agent.cancel({ kind: 'user' }, { keepInbox: true })
  console.log(`keepInbox cancel 保留排队：剩 ${agent.inbox.nextTurn.length} 条`)
  assert(agent.inbox.nextTurn.length === 1, 'keepInbox 应当保留排队工作')
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:148-159`（锚点 [K4] 在 :148）

后半段换到 `hang` 路由：先等 `agent/status` 报 `running`，再 cancel：

```ts
  const running = new Promise<void>((resolveRunning) => {
    const offStatus = ctx.on('agent/status', (payload) => {
      if (payload.agent === hangAgent && payload.status === 'running') {
        offStatus()
        resolveRunning()
      }
    })
  })
  hangAgent.followup(userMsg('这个请求会一直挂起'))
  await running
  console.log(`turn 已在途：status=${hangAgent.status}`)
  // [K5] 在途取消是真中止：cause 沿 signal 传到适配器，driver 把 turn 收尾记成 aborted。
  hangAgent.cancel({ kind: 'user' })
  await hangAgent.whenIdle()
  offEvent()
  console.log(`cancel 后：status=${hangAgent.status}，turn/end reason=${turnEndReason}`)
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:171-186`（锚点 [K5] 在 :182）

**实测**：

```text
=== S4 取消在途工作 ===
空闲时连续 cancel 不报错，status=idle
   …（略）
turn 已在途：status=running
cancel 后：status=idle，turn/end reason=aborted
```

出处：`examples/D05-dsh-agent-loop-demo/runtime/out-node.txt:18-23`（Node 实测，节选）

**机制**——`cancel()` 默认先 `inbox.clear()` 再中止在途活动；`keepInbox: true` 只中止、保留排队工作（`core/agent-loop/src/agent.ts:192-202`）。cancel 的 cause（`{ kind: 'user' }`）沿 signal 传到适配器的 `options.signal`，hang 路由抛出后被规范化为 `aborted` 终局，`turn/end` 的 `reason` 如实记录。

## 7 场景⑤：agent/status 的一个完整 turn（S5）

**考点** —— K6

![S5 · agent/status 的运行原理：一个完整 turn 产生 running → idle](diagrams/s5-status-turn.svg)

交互版：[s5-status-turn.html](diagrams/s5-status-turn.html) · IR 源：[s5-status-turn.architecture.json](diagrams/s5-status-turn.architecture.json)

**装配**——`s5` 路由。

**驱动**——监听 `agent/status` 收集迁移序列：

```ts
  const statuses: string[] = []
  // [K6] agent/status 的 emit 侧只传 { status }；融合分发器把 agent 主体注入 payload，
  // 所以根 ctx 上的监听器用 payload.agent === agent 过滤即可，subject 与 scope 不会分叉。
  const off = ctx.on('agent/status', (payload) => {
    if (payload.agent === agent) statuses.push(payload.status)
  })
  console.log(`初始 status：${agent.status}`)
  agent.followup(userMsg('跑一个完整 turn'))
  await agent.whenIdle()
  off()
  console.log(`status 变化：${statuses.join(' → ')}`)
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:196-206`（锚点 [K6] 在 :197）

**实测**：

```text
=== S5 agent/status 事件 ===
初始 status：idle
status 变化：running → idle
```

出处：`examples/D05-dsh-agent-loop-demo/runtime/out-node.txt:25-27`（Node 实测）

**机制**——`agent/status` 的 emit 侧只传 `{ status }`；`agentEvents()`（`core/agent/src/dispatch.ts:107-148`）构造融合分发器，把 agent 主体注入 payload 并绑定 scope carrier——**subject 与 scope key 不可能分叉**。所以根 ctx 上的监听器用 `payload.agent === agent` 过滤即可，类型声明里 payload 本来就带 `agent`（`core/agent/src/runtime-types.ts:310` 是 `agent/status`，`:418` 是 `agent/turn-stopping`）。

## 8 场景⑥：五个 agent 事件一次演齐（S6）

**考点** —— K7、K8

![S6 · 五个 agent 事件的运行原理：两条路由把分发点一次演齐](diagrams/s6-agent-events.svg)

交互版：[s6-agent-events.html](diagrams/s6-agent-events.html) · IR 源：[s6-agent-events.architecture.json](diagrams/s6-agent-events.architecture.json)

**装配**——`s6` 与 `fail` 两条路由：前者跑完整 turn（两个 step），后者第一个请求就失败。

**驱动**——五个监听器全部在 `agents.create()` **之前**挂上（`agent/created` 是 serial，漏挂就补不上），按 id 前缀过滤：

```ts
  // [K7] 五个 agent 事件各有模式：created 是 serial（漏挂就补不上）、pre-step / request /
  // request-error 是 waterfall、disposed 是 emit；payload.agent 都由融合分发器注入。
  const offCreated = ctx.on('agent/created', (payload) => {
    if (!mine(payload.agent)) return undefined
    created.push({
      id: String(payload.agent.id),
      source: payload.source,
      signal: payload.signal === undefined ? '未提供' : payload.signal.aborted ? '已中止' : '未中止',
    })
    return undefined
  })
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:224-234`（锚点 [K7] 在 :224）

`agent/request` 那一路是「只观察不拦截」——`next()` 给出本 step 冻结的调用配置，原样返回、一个字段都不改： <!-- check-deprecated:allow -->

```ts
  // [K7] agent/request 是 waterfall 但已标 @deprecated：next() 给出本 step 冻结的调用配置，
  // 原样返回、一个字段都不改——只观察不拦截。
  const offRequest = ctx.on('agent/request', async (payload, next) => { // check-deprecated:allow
    const config = await next()
    if (mine(payload.agent)) {
      requests.push({
        turn: payload.turn,
        step: payload.step,
        route: `${config.provider}/${config.model}`,
        maxTokens: config.maxTokens === undefined ? '未设' : String(config.maxTokens),
      })
    }
    return config
  })
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:249-262`（锚点 [K7] 在 :249）

五个监听器用完要手动收掉——根 ctx 上的监听不随 agent dispose 销毁：

```ts
  // [K8] 根 ctx 上的监听器不随 agent dispose 销毁：必须拿 off 句柄手动解除，
  // 否则 S2 的 steer 与 S6 的 created 都会泄漏到后面的场景。
  offCreated()
  offPreStep()
  offRequest()
  offRequestError()
  offDisposed()
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:299-305`（锚点 [K8] 在 :299）

**实测**：

```text
=== S6 agent 事件五连：created / pre-step / request / request-error / disposed ===
created → id=agent-loop-s6-…，source=startup，signal=未中止
   …（略）
disposed → id=agent-loop-s6-…
disposed → id=agent-loop-s6-fail-…
```
出处：`examples/D05-dsh-agent-loop-demo/runtime/out-node.txt:29-40`（Node 实测，节选、id 归一化；Bun 全量输出见 [runtime/out-bun.txt](runtime/out-bun.txt)）

**机制**——五个事件的模式、分发位置与 payload（「模式」是 cordis 的事件分发方式，五种分发对照见 [C03 篇](../C03-cordis-events-demo/README.md)：`serial` 依次等所有监听器、`waterfall` 的监听器可改写值再向下传、`emit` 只通知不拦截）：

| 事件 | 模式 | 分发位置（快照） | payload 关键字段 |
|---|---|---|---|
| `agent/created` | serial | `announce()`（`core/agent/src/index.ts:564`） | `agent` / `source` / `signal?` |
| `agent/pre-step` | waterfall | `preStep()`（`core/agent-loop/src/agent.ts:303`） | `agent` / `messages` / `turn` / `step` / `modelSelection` |
| `agent/request` | waterfall（**@deprecated**） | `prepareRequest()`（`agent.ts:637`） | `agent` / `turn` / `step`；`next()` 给出冻结的 `LlmCallConfig` | <!-- check-deprecated:allow -->
| `agent/request-error` | waterfall | `step()` 的 error / aborted 分支（`agent.ts:555`） | `failure` / `provider` / `retryPolicy` |
| `agent/disposed` | emit | `enter()` 的 detach（`core/agent/src/index.ts:528`） | `agent` |

三个容易误读的点：

- **step2 的 `messages=0`**：`messages` 是「这一步从 inbox 认领的批次」，不是整段历史——第一步认领了用户消息，回答步没有新消息。
- **`created` 的 `signal` 不是 undefined**：`agents.create()` 经工厂把初始化 signal 传进 `announce()`，正常创建时未中止；只有工厂不给 signal 时才是 undefined。
- **`request` 只观察、不拦截**。它标着 `@deprecated`（`runtime-types.ts:363`：「Retained for existing listeners; do not add new listeners」）；示例的写法是 `next()` → 记录 → 原样返回。想换模型/推理档用 `agent.model.select()`，改输出上限用 `AgentOptions.maxTokens`；而且 waterfall 之后 loop 会硬校验 provider/model 与 step 准备时固定的选择一致，不一致直接抛错（`agent.ts:642-647`）——它不是一条可用的改路由缝。

「只观察」在测试里是硬断言，不是口号：`Object.isFrozen(config) === true`，且 turn 以 `completed` 收尾（请求真的发出去了）。`fail` 路由不 override `providerRetryPolicy`，`LlmRuntime` 补默认 `normal` 策略（`maxRetries=5`），所以实测里 `retryPolicy=normal/maxRetries=5`；监听器返回 `next()`（默认 `undefined`）即「不接管恢复」，本示例没挂 `llm-retry`，失败就是终局——测试用「request 只发 1 次」证明这一点。

## 9 运行

```bash
cd examples/D05-dsh-agent-loop-demo
pnpm install             # @deepseek-ai/* 依赖（含自动安装的 peer）
#
pnpm start               # Node：六场景全离线，末行 AGENT_LOOP_OK
pnpm run start:bun       # Bun：不挂 ptc/subprocess，无需任何补丁，正文逐行一致
#
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
#
pnpm test                # node --test：五个 agent 事件的逐条断言
pnpm run test:bun        # Bun 的同一份测试（node:test 兼容层）
```

出处：`examples/D05-dsh-agent-loop-demo/package.json:10-14`（scripts 各行）

入口是官方 `boot()`，读 `cordis.yml` 与 patch 清单建起整棵服务树：

```ts
const ctx = await boot(
  'dsh-agent-loop-demo', CONFIG,
  loadOverlayPatches('dsh-agent-loop-demo', PATCH),
  undefined, BASE_URL,
)
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:36-40`

整棵树用完显式 dispose，末行打印成功标记：

```ts
await ctx.fiber.dispose()
console.log('\nAGENT_LOOP_OK')
```

出处：`examples/D05-dsh-agent-loop-demo/src/index.ts:326-327`

全量输出逐行落盘在 [runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)（Node 26.13.1 实测；Bun 1.4.5 除首行 runtime 标识外逐行一致；会话 id 已归一化为 `…`）。它就是三部分：首行 runtime 标识 + 第 3～8 节的六段实测 + 末行 `AGENT_LOOP_OK`：

```text
runtime = node v26.13.1
……
AGENT_LOOP_OK
```

出处：`examples/D05-dsh-agent-loop-demo/runtime/out-node.txt:1-42`（节选）

## 10 文件与验证

```text
D05-dsh-agent-loop-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 依赖、双运行时脚本；tsconfig 与 D02 逐字相同
├── .gitignore            # node_modules/ + .dsh-home/
├── cordis.yml            # []：根配置留空
├── cordis.patch.yml      # 十一行最小树：九行底座 + 两个自写插件
├── diagrams/             # 总览 + 六张场景运行原理图（各含 SVG / HTML / IR）
└── src/
    ├── index.ts          # 六场景主程序：boot() + inbox 干预 + 五个 agent 事件
    ├── events.test.ts    # S6 的五条事件断言（node:test / bun test 双跑）
    └── plugins/
        ├── word-count.ts       # 最小工具插件（与 D02 逐字相同）
        └── scripted-adapter.ts # 脚本化适配器（三条路由：正常 / hang / fail）
```

验证即「运行」节的同一套命令：`pnpm start` 末行 `AGENT_LOOP_OK`，`pnpm test` 五个用例全绿。

把 `fail` 路由改成正常返回，`pnpm test` 里 request-error 那条用例立刻变红，改回 `throw` 即恢复——这是「测试不是装饰」的反向验证。示例不依赖任何环境变量、端口或外部服务，安装完即可离线跑通（Node ≥22.18 / Bun ≥1.4.5）。

## 11 延伸阅读

- provider 缝的完整实现与真实调用：[D04 篇](../D04-dsh-llm-adapter-demo/README.md)。
- 会话日志的结构、落盘、恢复与读取面：[D06 篇](../D06-dsh-session-demo/README.md)。
- 重试与退避（`llm-retry`）：[D20 篇](../D20-dsh-reliability-demo/README.md)。

## 12 本篇不覆盖

- **其余 agent 事件**：`agent/inbox/inserted`、`agent/inbox/claimed`、`agent/inbox/discarded`、`agent/assistant-stream`、`agent/error` 也是真实事件，本篇只演五个加 `agent/turn-stopping`、`agent/status`；inbox 的可见行为用状态断言，不逐条订阅事件。
- **改写请求配置**：`agent/request` 被上游标为 `@deprecated`，示例故意只观察。换模型/推理档用 `agent.model.select()`，改输出上限用 `AgentOptions.maxTokens`；这两条缝不演示。 <!-- check-deprecated:allow -->
- **重试与退避**：`agent/request-error` 这里只观察默认终局（返回 `undefined`、不重试）；真正的重试执行器是 `llm-retry`，本篇没有装配。
- **真实 provider、会话恢复、压缩**：本篇全程脚本化、离线、没有落盘会话。

## 13 小结

- **不写循环**：推进由 driver 独占，宿主只「往 inbox 塞消息 + 听事件」——六段场景没有一行循环代码，只有干预与观察。
- **离线跑真 turn**：脚本化 LlmAdapter 在 provider 缝替换模型来源，只需实现 `stream()` 并尊重 `signal`，循环一行不改。
- **观察**：turn/step 边界、工具调用、助手消息都是会话日志与事件里的真实内容；五个 agent 事件的 payload 由融合分发器注入 `agent`，subject 与 scope 不分叉。
- **续跑**：steer 只在 `turn-stopping` 检查点续跑，别的时机只是普通入队。
- **排队**：`followup` / `steer` / `inject` 是同一 `send` 的三种包装，`wakeup=false` 只入队不唤醒——inbox 是持久待办，不是即时调用。
- **取消**：空闲幂等，默认清 inbox、`keepInbox` 保留排队、在途真实中止（`turn/end reason=aborted`）。
- **处置**：自写插件走 patch 清单声明，`registerAdapter` 随 fiber 自动回收；根 ctx 上的监听器要拿 off 句柄手动解除。

上一篇：[D04 · dsh 的模型接入示例](../D04-dsh-llm-adapter-demo/README.md) ｜ 下一篇：[D06 · dsh 的会话日志示例](../D06-dsh-session-demo/README.md)
