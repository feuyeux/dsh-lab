# D11 · dsh 的长期运行示例

本示例演示 dsh 里五种「活得比 turn 久」的机制：后台任务输出环、目标生命周期与续跑驱动、PTC `run_code`、workflow 编排、schedule 定时；S6 在它们之上补一层**产物与归属**——一次 turn 交付了什么（`present`）、改了哪些文件（`workspace-changes`）、这些记录归哪个 `workspace`。装配全在 `cordis.patch.yml` 里，boot 后全程在位，代码里没有一处 `ctx.plugin()`。

全程离线：jobs / goal / schedule 直接驱动服务 API，run_code / workflow 走 `callTool` 进真实工具管线；S6 的三次 turn 由自带的脚本化 `LlmAdapter` 驱动，**0 次真实模型调用、不需要 API key**。

> **先跑起来**
>
> ```bash
> cd examples/D11-dsh-jobs-demo
> pnpm install
> pnpm start          # 打印 S1–S6 六段：jobs 调度、goal、PTC、deliverables + 跑 6 条断言
> ```
>
> **学完你能** —— 用 jobs / schedule / goal 组织一个长期运行的任务，并说清 deliverables 与 workspace 的归属。
> **前置** —— D05、D10（循环与委派）；全程离线，不需要 key。

![D11 · 长期运行：五种机制的装配位置与推进方向](diagrams/long-running-flow.svg)

交互版：[long-running-flow.html](diagrams/long-running-flow.html) · IR 源：[long-running-flow.architecture.json](diagrams/long-running-flow.architecture.json)
（图只画五种「推进 turn」的机制；S6 的产物组不推进 turn，只记录 turn 的出手，故不在图里。）

> **引用口径**：文中 `pkg/src/file.ts:行` 均指本仓快照 `sources/deepseek-harness/packages/<组>/<pkg>/src/file.ts`（如 `tool-registry-ptc/src/ptc.ts:268` 即 `packages/core/tool-registry-ptc/src/ptc.ts` 的第 268 行）。jobs / goal / workflow 的宿主服务见 [packages/host](../../sources/deepseek-harness/packages/host)，goal 工具组见 [core/tools/src/index.ts](../../sources/deepseek-harness/packages/core/tools/src/index.ts)。

## 0 知识点清单

本篇 十四 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 后台任务没有「命令字符串」：producer 自己推输出，registry 只做有界环缓冲 | 第 3 节 · `src/index.ts:86` |
| K2 | 读游标每读一次推进一次，环缓冲有界 | 第 3 节 · `src/index.ts:107` |
| K3 | `kill` 只返回 `requested`，收尾靠 producer 的 cancel 钩子 | 第 3 节 · `src/index.ts:132` |
| K4 | goal 落在会话日志里，`revision` 是乐观锁 | 第 4 节 · `src/index.ts:148` |
| K5 | 挂了续跑驱动时 create 即 armed，离线演示必须 disarm | 第 4 节 · `src/index.ts:153` |
| K6 | 传输面与能力面分层：顶层只容 `run_code` | 第 5 节 · `src/index.ts:189` |
| K7 | workflow 在 SDK 声明里可见，PTC 模式下要从程序内调 | 第 6 节 · `src/index.ts:211` |
| K8 | schedule 的存储是 durable 的，服务面与工具面参数形状不同 | 第 7 节 · `src/index.ts:228` |
| K9 | `present` 的声明落在**会话**日志里，路径在声明时解析 | 第 8 节 · `src/deliverables.ts:134` |
| K10 | 变更摘要按 `(sessionId, seq)` 寻址，`cwd` 固定为 header cwd | 第 8 节 · `src/deliverables.ts:156` |
| K11 | workspace 账本记目录，成员资格由不可变的 header cwd 判定 | 第 8 节 · `src/deliverables.ts:272` |
| K12 | 换工作目录只改相对路径的解析基点，不改任何一层归属 | 第 8 节 · `src/deliverables.ts:291` |
| K13 | 变更记录只在真实 turn 里发生 | 第 8 节 · `src/scripted-adapter.ts:49` |
| K14 | 批接口是真实协议形状：`calls[].arguments` 是 JSON 字符串 | 第 5 节 · `src/tools.ts:45` |

## 1 机制：五种机制共用「注册 + 持久化 + 可观测」

**考点** —— K1、K4、K6、K8、K9、K11

一个 turn 结束了，它启动的东西怎么办？dsh 给出五种机制，各答各的问题：

| 机制 | 服务/包 | 回答的问题 |
|:-----|:--------|:-----------|
| 后台任务 | `jobs-local` + `tool-jobs` | 长命令的输出放哪、怎么按游标读、怎么取消？ |
| 目标 | `goal` + `goal-round-driver` + `tool-goal` + `command-goal` | 同会话的长期目标怎么落日志、怎么驱动自动续跑？ |
| 程序传输面 | `tool-registry-ptc` + `ptc-runtime-node` | 模型写的代码在哪个进程、什么边界里执行？ |
| 工作流 | `workflow-ptc` + `tool-workflow` + `subagent` | 多步脚本怎么编排 phase/log/args、怎么 fan-out 子代理？ |
| 定时 | `schedule` + `tool-schedule` | 到点把一条 prompt 送进会话，重启后还在吗？ |

五样东西的共同点：状态落在**会话日志或存储域**里，而不是只活在某个 Promise 里；都提供「服务 API + 工具面」两个入口。按位置分，Jobs 与 Schedule 在 turn 之外，Goal 在 turn 之内。

S6 是第六件事，但不是第六种机制：它不推进任何东西，只记录一次 turn 的**出手**。三者锚点不同，S6 的断言就落在这个差别上：

| 记录 | 落在哪 | 归属判据 |
|:-----|:-------|:---------|
| `deliverables/presented` | 声明它的**会话**日志 | `exec.agent.session`——谁调 `present` 就记谁 |
| `workspace/changes` + 摘要 | 会话日志 + Host 内存（`ctx.workspaceChanges`） | `(sessionId, seq)`；`cwd` 固定为 header cwd |
| `workspace` 账本 | storage-domain 的 `workspace` 域 | 目录 → 会话 id 列表，成员看**不可变 header cwd** |

## 2 装配：39 行分八组

**考点** —— K6、K8

执行器用 **tool-registry-ptc 替换 native**——`run_code` 只在 PTC 执行器下暴露：

```yaml
    # PTC 执行器：setExecutor 覆盖 native，run_code 成为模型可见的程序传输面。
    - id: tool-registry-ptc
      name: '@deepseek-ai/dsh-tool-registry-ptc'
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:19-21`

native 执行器只做「一次调用 = 一个工具」，不暴露 `run_code`；换成 PTC 之后模型才能提交一段程序，让多个工具在同一个沙箱进程里连续跑（S3/S4/S5 都靠它）。

| 组 | 行 | 职责 |
|:---|:---|:-----|
| base（9） | timer / system-prompt / tools / tool-registry-ptc / session / session-projection / agent / llm / agent-loop | 会话与工具管线的最小底座，执行器换成 PTC |
| 后台任务（2） | jobs / tool-jobs | 输出环 registry + 工具面 |
| 目标（5） | commands / goal / tool-goal / command-goal / goal-round-driver | 目标服务 + 工具 + /goal 命令 + 续跑驱动 |
| PTC 与沙箱（6） | subprocess / sandbox / sandbox-policy / fs-sandbox / working-directory / ptc-runtime | run_code 的宿主与边界 |
| 工作流（4） | subagent / subagent-spawn / workflow-ptc / tool-workflow | fan-out 宿主 + PTC 引擎 + 工具 |
| 存储与持久化（6） | storage / storage-json / storage-domain / session-log-deepseek / deepseek-llm-api-extensions / session-persistence-jsonl | schedule 的 durable 底座 + 会话落盘 |
| 定时（2） | schedule / tool-schedule | 到点把一条 prompt 送进会话 |
| 产物与归属（5） | tool-fs / tool-present / workspace-changes / workspace / scripted-adapter | 真实改动、交付声明、每轮变更摘要、目录账本、离线驱动 turn |

依赖链是硬约束，漏一行 boot 期就报缺依赖，不会静默降级：

- `ptc-runtime-node` 注入 fs + subprocess + sandbox + sandboxPolicy
- `workflow-ptc` 注入 subagents + ptcRuntime + sandboxPolicy + workingDirectory
- `schedule` 注入 agents + sessions + storageDomain + sessionPersistence
- `goal-round-driver` 注入 agents + goals + sessions
- `tool-present` 注入 tools + fs + agents + workingDirectory
- `workspace-changes` 注入 subprocess + fs
- `workspace` 注入 storageDomain + sessionPersistence

第二处必须显式配置的是存储域后端（不配时默认不是 json，schedule 的 durable 存取直接失败）：

```yaml
    - id: storage-domain
      name: '@deepseek-ai/dsh-storage-domain'
      config:
        backend: json
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:160-163`

## 3 场景①：后台任务与输出环

**考点** —— K1、K2、K3

**装配**——registry 与工具面两行：

```yaml
    # ── 后台任务：registry + 工具面 ────────────────────────────────────────
    - id: jobs
      name: '@deepseek-ai/dsh-jobs-local'

    - id: tool-jobs
      name: '@deepseek-ai/dsh-tool-jobs'
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:43-48`

**驱动**——`JobSpec` 没有「command 字符串」字段：producer 自己在 `run(job)` 里 `job.append(chunk, { channel })` 推输出，registry 只负责有界环缓冲、生命周期事件和按游标读取：

```ts
  const id = ctx.jobs.start({
    kind: 'bash',
    label: 'S1 演示任务',
    owner: sid,
    run(job) {
      job.append('第一行输出\n', { channel: 'stdout' })
      job.append('第二行输出\n', { channel: 'stdout' })
      job.updateProgress('2/2 done')
      // JobHooks 两项都必需：cancel 同步幂等，done 必须不 reject。
      return {
        cancel: () => {},
        done: Promise.resolve({ status: 'completed' as const, detail: 'S1 完成' }),
      }
    },
  })
  const listed = ctx.jobs.list(sid)
  console.log(`会话可见 job 数：${listed.length}`)
  assert(listed.length >= 1, 'job 未出现在列表里')

  const first = ctx.jobs.read(id, sid)
  console.log(`首次读：${first.chunks.length} 个 chunk，status=${first.job.status}`)
  assert(first.chunks.length === 2, '应当一次读到两个 chunk')
  const second = ctx.jobs.read(id, sid)
  console.log(`游标再读：${second.chunks.length} 个 chunk（游标已推进）`)
  assert(second.chunks.length === 0, '游标之后的重复读应当为空')
```

出处：`examples/D11-dsh-jobs-demo/src/index.ts:88-114`（锚点 [K1] 在 :86）

**实测**：

```text
=== S1 后台任务与输出环 ===
会话可见 job 数：1
   …（略）
kill 返回：requested
取消后状态：killed
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 3–8 行）

**机制**——`read(id, sid)` 每读一次游标推进一次，重复读为空；环缓冲是**有界**的，超出上限的旧 chunk 会被丢弃，所以「读过的取不到」是设计而不是 bug。`kill` 只返回 `'requested'`——它只是请求，真正收尾靠 producer 的 cancel 钩子把 done resolve 成 `{ status: 'killed' }`，所以演示里轮询等状态落定（100 × 10ms 上限）。

## 4 场景②：目标生命周期

**考点** —— K4、K5

**装配**——服务、工具、`/goal` 命令与续跑驱动四件套：

```yaml
    # ── 目标：服务 + 工具 + /goal 命令 + 续跑驱动 ──────────────────────────
    - id: commands
      name: '@deepseek-ai/dsh-commands'

    - id: goal
      name: '@deepseek-ai/dsh-goal'

    - id: tool-goal
      name: '@deepseek-ai/dsh-tool-goal'

    - id: command-goal
      name: '@deepseek-ai/dsh-command-goal'

    # 续跑驱动：只在 goal active 且 armed 时驱动自动续跑；
    # create/resume 都会 arm，演示里用 disarm 同步解除，避免离线环境偷跑 turn。
    - id: goal-round-driver
      name: '@deepseek-ai/dsh-goal-round-driver'
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:50-66`

**驱动**——create 后当场 `disarm`（离线演示必须），pause/resume 各带当前 revision：

```ts
  const goal = ctx.goals.create(agent, { objective: 'S2：演示目标对象落在会话日志里' })
  console.log(`create：phase=${goal.phase}，activation=${goal.activation}`)
  assert(goal.phase === 'active', '新目标应当 active')
  // [K5] 挂了续跑驱动时 create 即 armed（随时准备自动续跑），resume 也重新 arm；
  // 离线演示必须 disarm 同步解除，否则驱动会在 idle 边缘偷跑一个没有适配器的 turn。
  const disarmed = ctx.goals.disarm(agent)
  console.log(`disarm：activation=${disarmed?.activation}`)
  assert(disarmed?.activation === 'disarmed', 'disarm 应当解除续跑武装')

  const paused = ctx.goals.pause(agent, { id: goal.id, revision: disarmed?.revision ?? goal.revision })
  const resumed = ctx.goals.resume(agent, { id: paused.id, revision: paused.revision })
  console.log(`pause → ${paused.phase}；resume → ${resumed.phase}（activation=${resumed.activation}）`)
  assert(paused.phase === 'paused' && resumed.phase === 'active', 'pause/resume 相位迁移失败')
  assert(resumed.activation === 'armed', 'resume 应当重新武装续跑')
```

出处：`examples/D11-dsh-jobs-demo/src/index.ts:150-163`（锚点 [K4] 在 :148）

**实测**：

```text
=== S2 目标生命周期 ===
初始目标：(无)
   …（略）
/goal 执行：kind=success
complete：phase=complete
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 10–18 行）

**机制**——goal 落在会话日志里，`GoalRef` 带 revision 乐观锁：pause/resume/complete 都要传当前 revision，拿旧值被拒；armed/disarm 的语义见代码注释（K5）。一个会话同时只容一个未完成目标，重复 create 被拒（`goal "<id>" already exists`）。`/goal` 命令由 command-goal 行注册，`ctx.commands.execute(agent, '/goal', [], signal)` 直接执行。

## 5 场景③：PTC run_code

**考点** —— K6、K14

**装配**——run_code 的宿主与边界：

```yaml
    # ── PTC 与沙箱：run_code 的宿主与边界 ──────────────────────────────────
    - id: subprocess
      name: '@deepseek-ai/dsh-subprocess-local'

    - id: sandbox
      name: '@deepseek-ai/dsh-sandbox-local'

    # 沙箱模式按平台分流：macOS/Linux 用 workspace-write；Windows 退回 danger-full-access。
    # 原因是实测的宿主限制，不是本示例的 bug——本机（Windows 11 26300）上 ACL 受限子进程
    # 既读不到 node_modules 里的 PTC worker 入口（run_code 报 MODULE_NOT_FOUND，路径明明存在、
    # 普通身份可加载），也写不动工作区（deliverables 测试 0 条 present 记录）；同一份代码只把
    # 这一行改成 danger-full-access，start 与 test 立刻全绿。dsh-sandbox-local 自己也把
    # Windows 这一档标成 partial enforcement（NTFS 硬链接别名、他方 AppContainer 标记的树
    # 对低完整性子进程不可读）。补 ACL（FullControl）、改完整性标签、把依赖从 pnpm 硬链接
    # 换成真实副本、换 hoisted 布局，四种做法都试过且都无效。
    # 想恢复严格沙箱：把下面这行改回 mode: workspace-write，并接受本机 S3/S4 跑不起来。
    - id: sandbox-policy
      name: '@deepseek-ai/dsh-sandbox-policy'
      config:
        mode: !!js "process.platform === 'win32' ? 'danger-full-access' : 'workspace-write'"
        workspaceRoot: !!js "process.cwd()"

    - id: fs-sandbox
      name: '@deepseek-ai/dsh-fs-sandbox'

    - id: working-directory
      name: '@deepseek-ai/dsh-working-directory'
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:68-94`

**驱动**——先直调 workflow（被拒），再走 run_code：

```ts
  const direct = await callTool(ctx, 'workflow', {
    script: 'return 1', meta: { name: 'x', description: 'x' },
  }, agent)
  console.log(`顶层直调 workflow：isError=${direct.isError}，${preview(direct.content, 80)}`)
  assert(direct.isError && direct.content.includes('run_code'), 'PTC 模式应当拒绝顶层直调其他工具')

  // per-call 模式：程序是 async 函数体；输出走 inspect()（返回值不进模型可见文本），
  // 在沙箱子进程里执行。
  const result = await callTool(ctx, 'run_code', { code: 'inspect(6 * 7)', description: '演示程序传输面' }, agent)
  console.log(`run_code：isError=${result.isError}，${preview(result.content, 80)}`)
  assert(!result.isError && result.content.includes('42'), 'run_code 执行失败')
```

出处：`examples/D11-dsh-jobs-demo/src/index.ts:192-202`（锚点 [K6] 在 :189）

**实测**：

```text
=== S3 PTC run_code ===
顶层直调 workflow：isError=true，Error: unknown tool "workflow"; tools you can call directly: run_code
run_code：isError=false，42
```

**机制**——`run_code` 不在模型可见的工具列表里：它是 PTC 根注册表拥有的传输面，顶层只暴露 `run_code`（`tool-registry-ptc/src/index.ts`）。直接调别的工具报 `unknown tool … tools you can call directly: run_code`。程序在沙箱子进程（ptc-runtime-node 的 worker）里执行；输出用 `inspect(...)` 写进程序日志，`return` 的值只作为程序值、不自动进模型可见文本。装配里的 `executionMode: per-call` 明确选择「每次调用一个 async 函数体」的语义；边界就是 `sandbox-policy` 的那两行（`mode: workspace-write` + `workspaceRoot: process.cwd()`）。

## 6 场景④：workflow 脚本编排

**考点** —— K7

**装配**——fan-out 宿主 + PTC 引擎 + 工具；`subagent-spawn` 决定 providerName：

```yaml
    # ── 工作流：subagent 服务（fan-out 的宿主）+ PTC 引擎 + 工具 ───────────
    - id: subagent
      name: '@deepseek-ai/dsh-subagent'
      config:
        maxDepth: 1

    # workflow 启动即解析默认 provider（spawn）：不挂 provider 连不 fan-out
    # 的脚本也起不来；continuable 激活要求会话持久化（上面已挂）。
    - id: subagent-spawn
      name: '@deepseek-ai/dsh-subagent-spawn-in-process'
      config:
        providerName: spawn

    - id: workflow-ptc
      name: '@deepseek-ai/dsh-workflow-ptc'

    - id: tool-workflow
      name: '@deepseek-ai/dsh-tool-workflow'
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:132-149`

**驱动**——workflow 在 SDK 声明里可见，但 PTC 模式下要从 run_code 程序内的 `tools.*` 绑定调：

```ts
  const tools = ctx.tools.getAll().map(definition => definition.name)
  console.log(`顶层可见工具：${tools.join(', ') || '（无）'}（PTC 根注册表只暴露 run_code）`)
  assert(tools.includes('run_code') && !tools.includes('workflow'), 'PTC 顶层不应当直接列出 workflow')
  // [K7] workflow 只在 run_code 程序的 SDK 绑定里可见，PTC 模式下顶层不开放——
  // 脚本只用 phase/log/args 钩子、不 fan-out 子代理（离线可跑），必须从程序内调。
  const result = await callTool(ctx, 'run_code', {
    code: 'inspect(await tools.workflow({ script: \'phase("compute"); log("adding two numbers"); return args.a + args.b\', meta: { name: "add-two-numbers", description: "演示 workflow 脚本钩子" }, args: { a: 20, b: 22 } }))',
    description: '在程序内调 workflow',
  }, agent)
  console.log(`workflow：isError=${result.isError}，${preview(result.content.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>'), 80)}`)
  assert(!result.isError && result.content.includes('42'), 'workflow 脚本执行失败')
```

出处：`examples/D11-dsh-jobs-demo/src/index.ts:208-218`（锚点 [K7] 在 :211）

**实测**：

```text
=== S4 workflow 脚本编排 ===
顶层可见工具：run_code（PTC 根注册表只暴露 run_code）
workflow：isError=false，workflow "add-two-numbers" completed (0 agents). Return value: 42
```

**机制**——脚本只用 `phase/log/args` 钩子、不 fan-out 子代理，离线可跑；`tools.workflow` 的返回值经 `inspect` 写给模型。provider 解析与 continuable 的前提见装配注释。guest 程序经 **data URL 动态导入**注入 worker（`workflow-ptc/src/host.ts`）——这条缝在 Bun 下会断，修法见第 9 节缝 5。

## 7 场景⑤：schedule 定时任务

**考点** —— K8

**装配**——定时两行（durable 底座 `storage-domain` 见第 2 节）：

```yaml
    # ── 定时与提醒：到点把一条 prompt 送进会话 ─────────────────────────────
    - id: schedule
      name: '@deepseek-ai/dsh-schedule'

    - id: tool-schedule
      name: '@deepseek-ai/dsh-tool-schedule'
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:177-182`

**驱动**——服务 API 与工具面各调一次；注意两者参数形状不同：

```ts
  const entry = await ctx.schedule.create({
    title: '演示提醒',
    prompt: '检查演示状态',
    timing: { kind: 'after', after_seconds: 3600 },
    target: { kind: 'session', sessionId: sid },
  }, sid)
  console.log(`create：status=${entry.status}，title=${entry.title}`)
  assert(entry.status === 'active', '新建任务应当 active')

  const listed = await ctx.schedule.list()
  console.log(`list：total=${listed.total}`)
  assert(listed.total === 1, '应当恰好一个任务')
```

出处：`examples/D11-dsh-jobs-demo/src/index.ts:231-242`（锚点 [K8] 在 :228）

```ts
  const viaTool = await callTool(ctx, 'run_code', {
    code: `const created = await tools.schedule_create({ title: "工具面提醒", prompt: "检查工具面", rrule: "DTSTART:20270101T000000Z\\nRRULE:FREQ=DAILY;COUNT=1", target: "this_session" });
const listed = await tools.schedule_list({});
const deleted = await tools.schedule_edit({ id: created.id, action: "delete" });
inspect({ total: listed.total, deleted: deleted.deleted === true })`,
    description: '在程序内调 schedule 工具面',
  }, agent)
  console.log(`工具面 create/list/delete：isError=${viaTool.isError}，${preview(viaTool.content, 80)}`)
  assert(!viaTool.isError && /total:\s*2/.test(viaTool.content) && /deleted:\s*true/.test(viaTool.content), 'schedule 工具面执行失败')
```

出处：`examples/D11-dsh-jobs-demo/src/index.ts:247-255`

**实测**：

```text
=== S5 schedule 定时任务 ===
create：status=active，title=演示提醒
   …（略）
delete：deleted=true
删除后 list：total=0
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 28–33 行）

**机制**——存储是 durable 的（storage-json 落在 `.dsh-home/storages`）：上次运行残留的任务还在，所以先幂等清理保证计数确定。服务面 `timing: { kind: 'after', after_seconds }` + `target: { kind: 'session', sessionId }`；工具面（`tool-schedule/src/index.ts:375-383`）换成 `rrule`（RFC 5545 子集）+ `target` 枚举 `this_session/new_once/new`。默认 `new_once` 要 Host 能建会话（sessionController），本示例没挂那条缝，所以服务面显式选已存在的会话。

## 8 场景⑥：产物与归属

**考点** —— K9、K10、K11、K12、K13

**装配**——真实改动、交付声明、变更记录器、目录账本，外加离线驱动 turn 的适配器：

```yaml
    # ── 产物与归属：present 工具 + 每轮变更记录 + workspace 账本 ─────────────
    # tool-fs 只留 write：本示例借它制造"真实文件改动"（写前捕获走 fs/write-intent），
    # 读/编辑工具与本节无关。
    - id: tool-fs
      name: '@deepseek-ai/dsh-tool-fs'
      config:
        read: false
        readImage: false
        edit: false
        applyPatch: false

    - id: tool-present
      name: '@deepseek-ai/dsh-tool-present'
      config:
        maxFiles: 4

    # 变更记录器：S6 把 alpha/beta 各自做成微型仓库（自带 .git），快照只覆盖示例
    # 自己的目录；没装 git 的机器上自动退化为"文件工具改动的整文件捕获"。
    - id: workspace-changes
      name: '@deepseek-ai/dsh-workspace-changes'

    # workspace 账本：按目录登记项目、按会话 header cwd 记账（不是按当前 cwd）。
    - id: workspace
      name: '@deepseek-ai/dsh-workspace'
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:96-119`

```yaml
    # 脚本化适配器：S6 要跑"真实 turn"才能让记录器看到带 turn 的 tool/result
    # 与 agent/turn-stopping；它不连任何模型服务，按 model 路由查表产出 run_code。
    - id: scripted-adapter
      name: ./src/scripted-adapter.ts
```

出处：`examples/D11-dsh-jobs-demo/cordis.patch.yml:121-124`

`scripted-adapter` 只做一件事：冒充 provider，把「先调 `run_code`、再回答」这两步按 model 路由脚本化——`workspace/changes` 只在真实 turn 里记录，所以 S6 必须有它。

**驱动**——两个目录各自登记成 workspace（`alpha` / `beta`），两个会话的 header cwd 分别指向它们，然后跑三次真实 turn（A 在 alpha 写并交付 `report.md`；B 在 beta 写同名文件；B `cd` 到 `beta/sub` 后再写 `notes.md`）：

```ts
  programs.set('deliverables-alpha', [
    `const written = await tools.write({ file_path: 'report.md', content: ${JSON.stringify(alphaText)} })
const presented = await tools.present({ files: [{ path: 'report.md', description: 'alpha 报告' }] })
return { path: written.path, files: presented.files }`,
  ])
```

出处：`examples/D11-dsh-jobs-demo/src/deliverables.ts:250-254`

```ts
  let attachMismatch = ''
  try {
    await alpha.attachSession(sessionB)
  } catch (error) {
    attachMismatch = error instanceof Error ? error.message : String(error)
  }

  try {
    await alpha.attachSession(sessionA)
    await beta.attachSession(sessionB)

    const alphaAccounts = [alpha.sessionIds.includes(sessionA), alpha.sessionIds.includes(sessionB)] as const
    const betaAccounts = [beta.sessionIds.includes(sessionA), beta.sessionIds.includes(sessionB)] as const
    log(`attach：alpha 账本 [A=${alphaAccounts[0]}, B=${alphaAccounts[1]}]；beta 账本 [A=${betaAccounts[0]}, B=${betaAccounts[1]}]`)
    log(`跨挂探测：alpha.attachSession(B) ${attachMismatch === '' ? '未拒绝（错）' : '被拒绝（header cwd 不匹配）'}`)
    assert(alphaAccounts[0] && !alphaAccounts[1], 'alpha 账本应当只含会话 A')
    assert(!betaAccounts[0] && betaAccounts[1], 'beta 账本应当只含会话 B')
    assert(attachMismatch.includes('its cwd resolves to'), `跨 workspace 挂载应当被 header cwd 拒绝：${attachMismatch}`)
```

出处：`examples/D11-dsh-jobs-demo/src/deliverables.ts:264-283`（锚点 [K11] 在 :272）

**实测**：

```text
=== S6 deliverables 与 workspace 的归属 ===
workspace 账本：清理后 0 条 → 登记后 2 条（alpha / beta）
   …（略）
归属：目录 report.md → alpha 账本；beta/sub/notes.md → beta 账本；声明分别落在会话 A / 会话 B 的日志里
不串：alpha 摘要=1 条、cwd=alpha；beta 摘要=2 条、cwd 恒为 beta；跨会话查摘要=false
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 35–47 行）

**机制**——三个锚点各自为政：`present` 把文件写成 `deliverables/presented`（会话事件，路径在声明时解析成绝对路径，之后换目录也不会改写已交付的那条）；`workspace-changes` 在 `agent/turn-stopping` 里对齐 turn 首尾快照，把每轮改动写成 `workspace/changes` 事件（只带 turn 号），摘要本体留在 Host 的 `ctx.workspaceChanges` 上，按 `(sessionId, seq)` 取；`workspace` 账本只登记**目录**（持久化在 storage-domain 的 `workspace` 域），会话成员资格由不可变的 header cwd 判定，`workingDirectory.set()` 改的是「相对路径从哪解析」，不是归属。

所以实测里三次 turn 的落点各不相同：A 的产物记在**会话 A**、绝对路径在 `alpha/`，摘要 `cwd=alpha`、`files=[report.md (+2/-0)]`；B 在 `beta/` 写同名文件，两条声明互不覆盖；B 切到 `beta/sub` 后产物落在 `beta/sub/`（相对路径跟着目录走），但摘要的 `cwd` 仍是 `beta`、文件写成 `sub/notes.md`（归属看 header cwd，不看当前目录）。三条反向探针同时钉死「不串」：拿 A 的会话 id 查 B 的摘要序号取不到 B 的内容（序号是每个会话各自的计数器）；`beta/sub` 不被 `resolveByPath` 认成独立 workspace；`alpha.attachSession(B)` 被 header cwd 拒绝。

## 9 双运行时：Bun 的五条缝

Bun 侧要修五条缝，全部在加载期完成，未动 `node_modules`。总入口 [runtime/bun-preload.mjs](runtime/bun-preload.mjs)（198 行），由 `run-bun.mjs` 用 Node 拉起 Bun 并经 **BUN_OPTIONS** 注入——runner 是孙进程，命令行 `--preload` 到不了那一层，只有环境变量一路继承：

1. **runner 分隔符。** subprocess-local 的协议是 `process.execPath runner.js -- <argv>`，Bun 吞掉脚本后第一个 `--`。preload 用 `DSH_SUBPROCESS_RUNNER` + 文件名双判定，只在 runner 入口补回；preload 自己还补了一份 `process.env.BUN_OPTIONS`，因为 `bun test` 不能经 BUN_OPTIONS 传 `--preload`（Bun 会把 BUN_OPTIONS 前置到命令行，`test` 就不再是子命令），`run-bun-tests.mjs` 因此改用 CLI 的 `--preload`。
2. **`node:module` 具名导出缺失。** Bun 1.4.4 / 1.4.5 缺 `stripTypeScriptTypes` / `registerHooks` / `syncBuiltinESMExports`，ptc-runtime-node 直接导入失败、`ptc-runtime` 静默不激活。preload 把该包 lib 的 `from "node:module"` 重定向到 [runtime/lib/bun-shim.mjs](runtime/lib/bun-shim.mjs)（`Bun.Transpiler` 实现，保留上游 `slice(35, -2)` 依赖的前后缀）。**代价**：`registerHooks` 退化成空壳，程序内动态 import 不再经沙箱判决钩子——演示不依赖这一点，生产要留意。
3. **worker env 白名单清洗。** 宿主 spawn worker 时把 `process.env` 除白名单外全部置 undefined（`ptc-runtime-node/src/worker.ts:290-296`，白名单 `PATH/PATHEXT/SYSTEMROOT/WINDIR/TEMP/TMP` 见 `environment.ts:5`），`BUN_OPTIONS` 被清洗，preload 到不了 worker。穿透路径存在：`subprocess-local` 的 `childEnv(extra)` 在清洗后的父 env **之后**合并 extra（`spawn.ts:44-52`）。修法：preload 在宿主 `const handle = this.ctx.subprocess.spawn({` 锚点前注入 `env.BUN_OPTIONS = "--preload <path>"`，让 preload 随 extra 穿透到 worker；同一次注入还带上宿主 pid（`DSH_PTC_CONTROL_OWNER`，第 4 条判别控制通道要用）。
4. **fd 控制通道。** worker 与 runner 之间的控制通道是宿主建、经 runner 传下去的 socketpair，上游用 `new Socket({ fd: 7, … })` 打开（`subprocess/src/control.ts:19-24`）。Bun 两条平台坏法不同：[Windows](runtime/lib/bun-control-channel.mjs) 继承句柄不是 fd（`Socket({ fd })` 抛 `Unsupported fd type: UNKNOWN`），改用 koffi 直调 kernel32：扫句柄 4..4096（步长 4）、排除三个 std 句柄、`PeekNamedPipe` 确认是管道，再用 overlapped `ReadFile`（hEvent 在 x64 偏移 24）+ manual-reset event 轮询包成 Duplex。**判别哪一根才是控制通道**不能靠「恰好一根」：实测 worker 句柄空间里有 4 根管道（`\uv\0-27256`、`\uv\1-27256` 这类上游进程留下的、`\LOCAL\mojo…`、以及控制通道）。判据是 libuv 给 socketpair 起的名字带**建它的进程**的 pid——实测 runner（pid 24252，ppid 31044）的 fd 5/6/7 分别是 `\uv\0-31044`、`\uv\1-31044`、`\uv\2-31044`，worker 里那个控制句柄名字同样是 `\uv\2-31044`，31044 正是宿主。所以按「名字后缀 = 宿主 pid」挑，env 里没这个 pid 就大声报错并列出全部候选，不猜；[macOS / Linux](runtime/lib/bun-fd-channel.mjs) fd 是真的但 `Socket({ fd })` 一创建就 `Socket is closed`，改用异步 `fs.read`/`fs.write` 包成字节 Duplex，`EAGAIN` 退避 5ms，协议层不变。
5. **data URL 模块格式误判。** guest 经 `data:text/javascript,…` 动态导入（`workflow-ptc/src/host.ts:26-27`）。Bun 1.4.4 / 1.4.5 的格式判定被 guest 源码里的 class 字段与 `//#region` 注释触发，误按 CJS 包成 `{ __esModule, default }`，named export 全丢、报 `runWorkflowGuest is not a function`。[runtime/lib/bun-guest-import.mjs](runtime/lib/bun-guest-import.mjs) 把 data URL 解码落盘到 `.bun-guest-cache/<sha1>.mjs`（已 gitignore）再 import；preload 双侧补丁——宿主侧换掉 PROGRAM 模板的 import，worker 侧把该函数注入求值器 globals。

preload 的 `Bun.plugin` onLoad 按包名 filter 收得很窄，字符串精确匹配替换，不匹配就原样返回并在 stderr 留警告——上游改了写法应当立刻被看见，而不是静默失效。


（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）
## 10 运行

```bash
cd examples/D11-dsh-jobs-demo
pnpm install             # 45 个运行时依赖 + 3 个 devDependencies
pnpm start               # Node 侧（--no-warnings 抑制带随机 pid 的实验警告）
pnpm run start:bun       # Bun 侧（run-bun.mjs 用 Node 拉起 Bun 并注入 preload）
pnpm run typecheck       # 0 错误
pnpm test                # S6 的 node:test 六用例（临时 DSH_HOME）
pnpm run test:bun        # 同一批用例在 Bun 侧再跑一遍
```

`boot()` 入口只有五行，读两份 YAML，场景代码只驱动服务 API 与工具管线：

```ts
const ctx = await boot(
  'dsh-jobs-demo', CONFIG,
  loadOverlayPatches('dsh-jobs-demo', PATCH),
  undefined, BASE_URL,
)
```

出处：`examples/D11-dsh-jobs-demo/src/index.ts:58-62`

Node 与 Bun 正文 49 行除 runtime 行外逐行一致，这是硬指标——任何一条缝没补好都会在这里暴露。两处口径：`<id>` / `<uuid>` 是随机标识符的规范化占位，尾部 `…` 是 `preview()` 的 80 字符截断。

三个数字：**代码里 0 处 `ctx.plugin()`**；**0 次真实模型调用、3 个脚本化 turn**；**schedule 计数 1 → 2 → 0** 全程断言，durable 残留靠幂等清理消化。

## 11 文件与验证

前置条件：Node ≥ 22.18（实测 v26.13.1，原生 TypeScript 类型剥离）；Bun ≥ 1.4.4（实测 1.4.5）；Windows 上先给工程目录补一次 FullControl（含 WRITE_OWNER，否则 Win32 5，根因见 [dsh-sandbox-demo](../D09-dsh-sandbox-demo/README.md) §3 S2）。不需要 API key，不访问网络（`pnpm install` 除外）。`pnpm test` / `pnpm run test:bun` 在临时 `DSH_HOME` 与临时 workspace 根里跑，不碰工程内的 `.dsh-home`。

目录结构（`node_modules`、`.dsh-home`、`.bun-guest-cache` 除外，后两者已 gitignore）：

```text
D11-dsh-jobs-demo/
├── cordis.yml              # []，装配全在 patch
├── cordis.patch.yml        # 39 行树（八组见第 2 节）
├── package.json            # 45 个运行时依赖（全部 0.3.0-rc.2 / cordis 4.2.0）
├── pnpm-workspace.yaml / tsconfig.json
├── .gitignore              # node_modules/ + .dsh-home/ + .bun-guest-cache/
├── src/
│   ├── index.ts            # 六场景驱动，267 行（S1–S5 内联 + S6 调用）
│   ├── deliverables.ts     # S6：两个 workspace / 三次真实 turn / 归属断言（414 行）
│   ├── scripted-adapter.ts # 脚本化 LlmAdapter：按 model 队列产出 run_code（81 行）
│   ├── deliverables.test.ts# node:test 六用例，与 S6 共用场景（176 行）
│   └── tools.ts            # callTool / preview 封装
├── runtime/
│   ├── run-bun.mjs         # Node 拉 Bun + BUN_OPTIONS 注入 + 版本回退候选
│   ├── run-bun-tests.mjs   # `pnpm run test:bun` 入口：扫测试文件 + CLI --preload
│   ├── bun-preload.mjs     # 五条缝的总入口
│   ├── lib/                # bun-shim / bun-control-channel / bun-fd-channel / bun-guest-import
│   ├── out-node.txt        # Node 侧留档
│   └── out-bun.txt         # Bun 侧留档
└── diagrams/               # 长期运行流程图：SVG / 交互 HTML / IR
```

Bun 侧必须经 `run-bun.mjs` 启动而不是直接 `bun src/index.ts`：命令行 `--preload` 到不了 worker 孙进程（第 9 节缝 3）。

按顺序验证（命令见第 10 节）：`pnpm start` 末行 `JOBS_OK`，与第 3～8 节实测一致；`pnpm run start:bun` 除 runtime 行外与 Node 逐行一致；再跑一遍 `pnpm start`，schedule / workspace 的幂等清理让计数断言仍全过；`pnpm test` 与 `pnpm run test:bun` 六用例通过（临时 `DSH_HOME`，不碰工程 `.dsh-home`）；跑完 `git status` 里 `cordis.patch.yml` 无变化——运行时改动不写回配置。

## 12 延伸阅读

jobs / goal / PTC 的源码：[jobs 包](../../sources/deepseek-harness/packages/jobs/jobs/src/index.ts) 与 [app-boot](../../sources/deepseek-harness/packages/boot/app-boot/src/index.ts) 的 ready 判定；工作区归属与结构化状态四归属见 [D13 篇](../D13-dsh-storage-demo/README.md)；交付物落盘见 [D15 篇](../D15-dsh-chat-demo/README.md)。

## 13 本篇不覆盖

- **不做真实的模型推理**。S6 的三次 turn 由 `scripted-adapter` 按 model 队列产出 `run_code`，验证的是「turn → 工具 → 记录器 → 展示查询」这条链路；provider 的重试、限流、流式增量都不在范围（见 [dsh-llm-adapter-demo](../D04-dsh-llm-adapter-demo/README.md) 与 [dsh-perf-metrics-demo](../D16-dsh-perf-metrics-demo/README.md)）。
- **不渲染前端卡片**。`deliverables/presented` 与 `workspace/changes` 都是只给客户端读的事件；本示例只断言事件与服务返回值，不演 `ui-deliverables` 的 turn 尾卡片与文件打开（宿主/网关面见 [dsh-web-host-demo](../D18-dsh-web-host-demo/README.md)）。
- **不覆盖 git 之外的复杂仓库形态**。`workspace-changes` 的快照走 `git add --all` + `write-tree` + `diff-tree`；子模块、`core.splitIndex`、git-lfs 等边界只在上游 README 里，本示例用两个微型仓库规避。无 git 时自动退化为「文件工具改动的整文件捕获」，断言对两条路径都成立。
- **不演 workspace 的归档 / 置顶 / 隐藏**。账本这里只用 `create` / `attachSession` / `resolveByPath` 与 `sessionIds`；`archiveSession`（含活动探测、`stopActivity`）与会话历史的 bootstrap 语义留待专门示例。
- **不覆盖 `present` 的错误面**。缺失文件、目录、符号链接、超出 `maxFiles` 的拒绝路径由上游 `tool-present` 的测试覆盖，本示例只走成功路径 + 归属断言。

## 14 小结

这个示例验证了五件事：

1. **状态要落盘**——jobs 输出环、goal 会话日志、schedule 存储域，没有一样只活在 Promise 里；durable 残留用幂等清理消化。
2. **传输面与能力面分层**——run_code 是执行器拥有的顶层入口，其他工具从程序内 `tools.*` 绑定调；顶层直调被大声拒绝。
3. **续跑由 armed 开关控制**——armed/disarmed 决定 round-driver 是否接管，离线演示必须 disarm；revision 乐观锁贯穿 goal 的每次相位迁移。
4. **产物归属分两层**——`present` / `workspace-changes` 的记录都挂在**会话**上，会话按不可变的 header cwd 归到 workspace 账本；`workingDirectory.set()` 只改相对路径的解析基点。三条反向探针让「不串」变成可执行断言，而不是叙述。
5. **Bun 的五条缝可以在加载期修完**——runner 分隔符、node:module 导出、worker env 白名单、fd 控制通道、data URL 误判，全部由本工程自带的 runtime/ 迷你层修补，未动 node_modules。

兄弟示例：[dsh-sandbox-demo](../D09-dsh-sandbox-demo/README.md)（run_code 脚下的边界栈）、[dsh-subagent-demo](../D10-dsh-subagent-demo/README.md)（workflow fan-out 的宿主与深度预算）、[dsh-session-demo](../D06-dsh-session-demo/README.md)（goal 与 schedule 落脚的会话日志）。
上一篇：[D10 · dsh 的委派示例](../D10-dsh-subagent-demo/README.md) ｜ 下一篇：[D12 · dsh 的外部能力接入示例](../D12-dsh-skills-mcp-demo/README.md)
