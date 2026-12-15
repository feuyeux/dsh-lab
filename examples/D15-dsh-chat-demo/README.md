# D15 · dsh 的 chat 示例

本示例是一个**完全独立**的 dsh 交互式终端：把整个目录拷到任何地方，`pnpm install` 之后就能 `pnpm start` 进 REPL 与真实模型对话，另有探针、回看与离线场景几条入口（命令见第 7 节）。全部装配在 `cordis.patch.yml`（89 个条目）里声明，boot 后全程在位，代码里没有一处 `ctx.plugin()`。

基于 `@deepseek-ai/*` 0.3.0-rc.2 的双运行时（Node 与 Bun）实测等价。**探针、测试、离线场景、会话回看全程不需要 key；只有真实对话需要本目录 `.env`。**

> **先跑起来**
>
> ```bash
> cd examples/D15-dsh-chat-demo
> pnpm install
> pnpm start          # scenarios 子命令打印五个稀疏包场景 + 跑 28 条断言
> ```
>
> **学完你能** —— 读懂 dsh-chat 的 89 行装配清单，并用 info / sessions / traj 三个探针检查一棵活树。
> **前置** —— D01、D05、D14（装配、循环、护栏）；`pnpm start`（真实对话）需要 `LLM_API_KEY`，`pnpm run scenarios` / `info` / `sessions` / `traj` / `pnpm test` 不需要。

![D15 · dsh 交互式终端：一次输入到一次 turn 的完整路径](diagrams/chat-repl-flow.svg)

交互版：[chat-repl-flow.html](diagrams/chat-repl-flow.html) · IR 源：[chat-repl-flow.architecture.json](diagrams/chat-repl-flow.architecture.json)

## 0 知识点清单

本篇 二十 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 装配是声明式的：89 个条目全在 `cordis.patch.yml`，代码里零 `ctx.plugin()` | 第 1 节 · `src/boot.ts:171` |
| K2 | home 指向示例内：不继承外层 shell 的 `DSH_HOME`，状态不污染用户目录 | 第 1 节 · `src/boot.ts:126` |
| K3 | 临时根要真能写 ACL：探针直接调沙箱自己的 `AclWriteGrant`，icacls 会给假阳性 | 第 1 节 · `src/boot.ts:96` |
| K4 | 服务类型增强集中在一处：`declare module` 必须 import 才看得见 `ctx.xxx` | 第 2 节 · `src/services.ts:15` |
| K5 | 探针钉目录不钉数量：`extra` / `absent` 两向都查，一换一替换也抓得住 | 第 3 节 · `src/cli/bin.ts:227` |
| K6 | shell 工具名随平台切换：POSIX 是 `bash`、Windows 是 `pwsh`，两行互 `disabled` | 第 3 节 · `src/cli/bin.ts:147` |
| K7 | `.env` 自己解析：只认 `KEY=VALUE` 与 `#` 注释，且不覆盖已存在的环境变量 | 第 3 节 · `src/cli/bin.ts:30` |
| K8 | 只有一条循环：普通输入进 inbox 后等 `whenIdle`，turn 推进全在 agent-loop | 第 4 节 · `src/cli/repl.ts:360` |
| K9 | 审批与提问是 agent 作用域的 waterfall：注册在 `setup` 回调里，释放即解绑 | 第 4 节 · `src/cli/repl.ts:172` |
| K10 | 事件签名不对称：`session/event` 是两个位置参数，`tool/result` 的消息体在 `data.message` | 第 4 节 · `src/cli/repl.ts:216` |
| K11 | 斜杠命令分两类：官方命令落进会话日志，本地命令不落 | 第 4 节 · `src/cli/repl.ts:337` |
| K12 | 默认路由自己兜底：`agentDefaultModel` 只是配置服务，入口要读 `currentSelection()` | 第 4 节 · `src/cli/repl.ts:135` |
| K13 | 管道输入要自己排队：readline 构造后就缓冲完了，等 `question()` 就丢行 | 第 4 节 · `src/cli/term.ts:104` |
| K14 | 折叠是纯函数：`turn/start` 开 turn、只认人类首条、尾部无 `turn/end` 也闭合 | 第 5 节 · `src/cli/traj.ts:53` · `src/cli/traj.test.ts:19` |
| K15 | 读会话走官方精确读面：`readSession()` 先做完整 replay 校验 | 第 5 节 · `src/cli/traj.ts:240` |
| K16 | 脚本化路由不进装配清单：进程内 `registerAdapter`，场景结束就回收 | 第 6 节 · `src/scenarios/suite.ts:251` |
| K17 | 模型路由是缝：实现 `stream()` 就能当一条路由，按 `purpose` / `model` 分流 | 第 6 节 · `src/scenarios/scripted.ts:93` |
| K18 | 观察而不改写请求：适配器只记下模型实际收到了什么 | 第 6 节 · `src/scenarios/scripted.ts:63` |
| K19 | 场景与测试共用同一份事实：打印的数字就是断言钉住的数字 | 第 6 节 · `src/scenarios/index.ts:48` · `src/scenarios/five-packages.test.ts:40` |
| K20 | 场景走独立入口：不往 `bin.ts` 里加分支，`chat` / `info` / `sessions` / `traj` 行为不变 | 第 6 节 · `src/scenarios/index.ts:39` |

## 1 机制：一次输入到一次 turn

**考点** —— K1、K2、K3

三层就位，一次输入只走一条路：

```text
cordis.patch.yml（89 条）──boot()──▶ 19 个服务 + 27 个工具
                                          │
    stdin ──handleInput──▶ agent.followup(createUserMessage) ──▶ dsh-agent-loop
                                          │                      （turn/step/工具/压缩/重试）
                                          └──agent/assistant-stream──▶ 流式渲染
```

**没有第二套循环**：普通输入只有一句 `agent.followup(...)` 塞进 inbox 再 `await agent.whenIdle()`；turn/step 推进、工具调度、压缩、重试全部由 `dsh-agent-loop` 完成。REPL 只做三件事——渲染流式帧、回答 agent 作用域的审批/提问、把斜杠命令路由到官方 `commands` 服务。

`src/boot.ts` 只做三件事（`bootChatDemo`，189 行）：把 `DSH_HOME` 指向示例内 `.dsh-home/`、调官方 `boot()` 组合根表与 patch 层、把 Context + home + dispose 交给调用方：

```ts
export async function bootChatDemo(options: {
  prepare?: (ctx: Context) => void | Promise<void>
} = {}): Promise<ChatDemo> {
  ensureWritableTemp()
  const home = ensureDemoHome()

  if (!existsSync(ROOT_CONFIG)) throw new Error(`dsh-chat-demo: 缺少根配置 ${ROOT_CONFIG}`)
  if (!existsSync(PATCH_CONFIG)) throw new Error(`dsh-chat-demo: 缺少装配清单 ${PATCH_CONFIG}`)

  // loadOverlayPatches 做结构校验，并把 `name: './src/...'` 相对路径锚定成
  // 本文件同目录的 file:// URL。返回的已是扁平 PatchOptions[]，不要再套数组。
  const patches = loadOverlayPatches('dsh-chat-demo', PATCH_CONFIG)

  const ctx = await boot(
    'dsh-chat-demo',
    ROOT_CONFIG,
    patches,
    options.prepare,
    pathToFileURL(DEMO_ROOT + '/').href,
  )

  return {
    ctx,
    home,
    async dispose() {
      // 根 fiber 卸载按注册逆序跑完全部 disposer（flush 会话日志、关 SQLite、
      // 停子进程、注销工具）。
      await ctx.fiber.dispose()
    },
  }
}
```

出处：`examples/D15-dsh-chat-demo/src/boot.ts:158-190`（锚点 [K1] 在 :171）

| 能力 | 靠什么 | 本示例的落点 |
|:--|:--|:--|
| 服务装配 | 官方 `boot()` + 声明式 patch | `cordis.patch.yml` |
| 模型路由 | 自写 Anthropic 兼容适配器 | `src/plugins/anthropic-compat/`（llm-adapter 篇的副本） |
| 安全护栏 | `tools/pre-execute` waterfall | `src/plugins/safety-guardrail/`（guardrail 篇的副本） |
| 交互 REPL | agents.create + 事件订阅 | `src/cli/repl.ts`（490 行）：流式渲染、审批菜单、提问菜单 |
| 会话回看 | session-persistence-jsonl + replay | `src/cli/traj.ts`（393 行）：turn 折叠、事件明细、surface |
| 装配自检 | 19 必检服务 + 工具目录断言 | `src/cli/bin.ts info`：`BOOT_PROBE` 机器可读标记 |
| 五包离线场景 | 真实装配树 + 进程内脚本化 `LlmAdapter` | `src/scenarios/`：不需要 key |

> 两份副本是完全独立的代价：anthropic-compat 与 safety-guardrail 各自与 llm-adapter 篇、guardrail 篇同源但互不引用——拷走本目录不需要带兄弟示例，改一处也不波及另一处。逐行 diff：适配器副本只差头注释与缺 key 报错文案，护栏副本只差头注释，其余逐字一致。

## 2 装配：89 个条目驱动一切

**考点** —— K1、K4

`cordis.yml` 留空（`[]`），全部装配来自 [`cordis.patch.yml`](cordis.patch.yml)（456 行文本）：一个顶层数组内含一条 `insert`，一次性挂载整棵树。按功能分 13 组：

| 组 | 条目 | 代表行 |
|:--|--:|:--|
| 基础设施 | 1 | timer |
| 模型接入层 | 5 | llm、llm-retry、llm-anthropic-compat（自写）、llm-deepseek、agent-default-model |
| 会话核心 | 11 | session、session-log-deepseek、session-persistence-jsonl、session-query-sqlite、session-title-llm |
| 存储栈 | 5 | storage、storage-json、storage-domain、session-projection-cache、session-reference |
| Agent 循环 | 2 | agent、agent-loop（agents 空表，REPL 运行时创建） |
| 上下文工程 | 9 | system-prompt、token-meter、compaction-basic、tool-result-pruner、spill-policy |
| 工具运行时 | 4 | tools、tool-registry-native、safety-guardrail（自写）、timeout-policy |
| 人机交互 | 9 | user-approval、user-questions、commands、plan-mode、permission |
| 文件与进程边界 | 16 | subprocess、sandbox-policy、fs-sandbox、tool-fs、pwsh-sandbox（Windows） |
| 委派 | 6 | subagent-spawn、subagent-fork、tool-subagent、tool-subagent-control |
| 长期运行 | 8 | jobs、goal、ptc-runtime、workflow-ptc、tool-workflow |
| 外部能力接入 | 10 | skill-filesystem、agent-instructions、mcp-resources、web、tool-web |
| 凭据与诊断 | 3 | authorization、credentials、invariants |

关键行摘录（完整清单见文件本体；摘录里用 `…（略）` 标出被省略的行段）：

```yaml
# 本示例的自写 provider：Anthropic Messages 兼容适配器。
# 路由名 anthropic-compat；MiniMax / Fuyao 等 Anthropic 兼容网关走这里。
- id: llm-anthropic-compat
  name: './src/plugins/anthropic-compat/index.ts'
  config:
    provider: anthropic-compat
    apiKeyEnv: LLM_API_KEY
    maxTokens: 8192

…（略）

# Agent 默认走到哪条路由。默认指向本示例的 anthropic-compat，
# 可用 DSH_MODEL_PROVIDER / DSH_MODEL 覆盖（例如切到 deepseek-official）。
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: !!js "process.env.DSH_MODEL_PROVIDER ?? 'anthropic-compat'"
    model: !!js "process.env.DSH_MODEL ?? process.env.LLM_MODEL ?? 'MiniMax-M3'"

…（略）

# 本示例的安全护栏插件（副本）：pre-execute 观察 + 脱敏预览，
# 默认只观察不拦截；DSH_GUARDRAIL=0 可整行关掉做对照。
- id: safety-guardrail
  name: './src/plugins/safety-guardrail/index.ts'
  disabled: !!js "process.env.DSH_GUARDRAIL === '0'"
  config:
    previewChars: 240

…（略）

# trajectory 的落盘：每会话一份 JSONL，根目录在本示例 .dsh-home/sessions。
- id: session-persistence-jsonl
  name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: !!js dshHomePath('sessions')

# trajectory 的读取：ctx.sessionQuery（精确读、标题、lineage）。
# openAt: never = 不落 SQLite、不做全文索引；精确读照常可用。
- id: session-query-sqlite
  name: '@deepseek-ai/dsh-session-query-sqlite'
  config:
    path: ':memory:'
    openAt: never

…（略）

    # rc.3：baseURL/apiKeyEnv/apiKey 已不是 schema 字段，凭据跟随会话选择。
    - id: web-deepseek-api
      name: '@deepseek-ai/dsh-web-deepseek-api'
```

出处：`examples/D15-dsh-chat-demo/cordis.patch.yml:40-438`

> 依赖链：`boot()` → loader 读 patch → 全部条目按 inject 拓扑激活 → `llm`（两条路由）/ `sessions` / `tools`（27 个）/ `agentLoop` / `approval` / `jobs` / `invariants` 等 19 个必检服务在场。与 dsh-base 刻意不同的只有「去掉冗余」：不挂 profile 专属行（plugin-manager、hmr、config-editor、settings、api-gateway、otel 遥测——它们需要 profileContext），agent-loop 的 agents 保持空表。装配方式与逐行读法见 [boot 篇](../D01-dsh-boot-demo/README.md)。

两处配置值得单独看：

- **`maxTokens: 8192` 是实测值**：fuyao 网关的推理模型会把小额 maxTokens 全花在 thinking 上（实测 1024 仍零正文、`finish=max-tokens`），8192 才有正文。
- **`web-deepseek-api` 行不带 config**：0.3.0-rc.2 里 baseURL/apiKeyEnv/apiKey 不再是 schema 字段，凭据跟随会话选择；`web-search-deepseek` 仍接受 apiKeyEnv。

## 3 场景①：`info` 启动探针——把「装配在场」变成断言

**考点** —— K5、K6、K7

**装配**——`info` 不新增任何装配行：它用同一个 `bootChatDemo()` 起整棵树，只读不写。判据写在 `src/cli/bin.ts`：19 个必检服务逐一 `ctx.get` 断言在场，工具按**完整目录**（`EXPECTED_TOOL_NAMES` 27 项）双向比对 extra / absent。

**驱动**——`info` 子命令的核心就是这三段：取服务、取工具、借临时 agent 盘命令：

```ts
    const missing = REQUIRED_SERVICES.filter((name) => demo.ctx.get(name as never) === undefined)
    const tools = demo.ctx.tools.getAll()
    // commands.list 按 agent 作用域求值；info 只想要全局盘点，所以借一个临时 agent。
    const probe = await demo.ctx.agents.create({
      sessionId: SessionId(`info-${Date.now().toString(36)}`),
      meta: { cwd: process.cwd() },
    })
    const commands = demo.ctx.commands.list(probe.agent)
    await probe.dispose()
```

出处：`examples/D15-dsh-chat-demo/src/cli/bin.ts:204-212`（锚点 [K5] 在 :227）

**实测**（本机实跑，命令回显与 banner 前的空行已略去）：

```text
dsh-chat-demo 装配概况
  工程      /Users/han/codingx/dsh-lab/examples/D15-dsh-chat-demo
   …（略）
```
`pnpm run info:bun` 与上面逐行一致（只有 `$ …` 回显行不同）。`工程` / `harness` 两行是本机绝对路径，换机器会变。

**机制**——为什么钉**目录**而不只钉数量：数量抓得住增删，抓不住「一换一替换」（27 个里换掉一个仍是 27），所以同时比对 extra 与 absent 两向，任何一项不符就非零退出并打印 `missing / extra / absent` 三组。两处平台相关：

- **shell 工具名随平台**：POSIX 挂 `tool-bash`（工具名 `bash`），Windows 挂 `tool-pwsh`（工具名 `pwsh`），两行互相 `disabled`，所以目录只差这一个名字、总数不变——`bin.ts` 的 `SHELL_TOOL_NAME` 按平台取，写死 `pwsh` 会让 macOS/Linux 的 `info` 永远报 absent。
- **Bun 下的静默退化**：若 ptc-runtime 的 shim 没生效，工具会静默掉到 26（单测可能全绿），只有把服务清单与工具目录变成断言才抓得住——这正是探针存在的理由。

## 4 场景②：`chat` REPL——三类监听、两类命令、一条循环

**考点** —— K8、K9、K10、K11、K12、K13

**装配**——`chat` 同样不新增装配行：`bin.ts` 的 `chat` 子命令 `bootChatDemo()` 后 `new Repl(ctx).run(options)`，`finally` 里 `demo.dispose()`。REPL 与装配清单解耦，所以换一行配置不需要改 REPL。

**驱动**——REPL 本体 490 行（[src/cli/repl.ts](src/cli/repl.ts)），结构就五段：

| 方法 | 职责 |
|:--|:--|
| `Repl.run()` | startAgent → renderBanner → 读-求值循环（EOF / `/quit` 退出）→ teardown |
| `startAgent()` | 默认路由兜底（`currentSelection()`）；`agents.create` / `resume` 的 `setup` 回调里调 `composeAgentScope` |
| `composeAgentScope()` | agent 作用域的两个 waterfall 回答器：`approval/request`（y/n → `allowed-once` / `rejected`）与 `user-questions/request`（选项菜单 + 自由回答） |
| `installGlobalListeners()` | `agent/assistant-stream`（流式帧）、两个 `session/event`（turn 收尾 / 工具行）、`agent/error`、`agent/status` |
| `handleInput()` | 官方命令走 `ctx.commands.execute`，本地命令（`/help` `/traj` `/sessions` `/new` `/model`）不落日志，其余 `agent.followup(createUserMessage(...))` + `whenIdle()` |

两个容易读错的签名在代码注释里留了痕：

- `session/event` 是**两个位置参数** `(session, event)`，不像 `agent/*` 收一个 payload 对象——按 payload 解构会永远拿不到事件且不报错；
- `tool/result` 的消息体在 `data.message` 里，不是摊在 `data` 上。

**实测**——无 key 也能跑冒烟（`printf '' | pnpm start`：空 stdin 即 EOF 退出，退出码 0）。`session` 是随机 UUID，每次运行都不同，核对时按 `<uuid>` 归一化，其余逐行一致：

```text
dsh-chat-demo · 交互式会话
   …（略）
(EOF，退出)
```

真实对话需要 `.env`，本机无 key 未能复跑；下面是**有 key 时的实测留档**（`chat-real-node.txt`，fuyao 网关，问题经 stdin 喂入后 `/quit`）：

```text
dsh-chat-demo · 交互式会话
   …（略）
— turn 1 completed
```
（全量留档见 [chat-real-node.txt](chat-real-node.txt)）

同一留档集里的缺 key 路径（移走 `.env` 后直接提问）：启动照常，首次提问在调用期 fail loud，不静默、不假回答：

```text
dsh-chat-demo · 交互式会话
   …（略）
— turn 1 error
```
（全量留档见 [chat-nokey-node.txt](chat-nokey-node.txt)）

**机制**——三件事决定 REPL 的形状：

- **审批/提问是 agent 作用域的 waterfall**：`agents.create` / `resume` 的 `setup` 回调里注册，agent 释放时自动解绑，不用手工记 disposer。
- **渲染是全局监听**：`agent/assistant-stream` 逐 chunk 画流式文本与 thinking 块（thinking 只在 TTY 下灰字刷新），`session/event` 处理 `turn/end` 与 `tool/call` + `tool/result`，`agent/error` 保证运行期错误可见。
- **默认路由兜底**：0.3.0-rc.2 的 `agentDefaultModel` 只是配置服务（`currentSelection()` / `saveSelection()`），不再自动填进 AgentOptions；`startAgent` 在未显式指定路由时读 `currentSelection()`，否则首轮直接报 `has no provider/model`。

## 5 场景③：`sessions` / `traj`——落盘与折叠

**考点** —— K14、K15

**装配**——读侧只依赖两行：`session-persistence-jsonl`（写 `.dsh-home/sessions/`）与 `session-query-sqlite`（`openAt: never`，精确读可用、不做全文索引）。

**驱动**——数据来源是官方 `ctx.sessionQuery.readSession()`（完整 replay 校验见 [K15]）。折叠成 turn 的规则在 `foldTurns()`（导出，6 个纯函数测试钉住）：

```ts
export function foldTurns(events: readonly SessionEvent[]): Turn[] {
```

出处：`examples/D15-dsh-chat-demo/src/cli/traj.ts:57`（锚点 [K14] 在 :53）

规则四条：`turn/start` 开新 turn；`user/message` 只认**人类**首条（runtime-context、skills 提示也是 `user/message`，按 `source.kind` 过滤掉）；`step/start`、`tool/call` 计数、assistant usage 累计；`turn/end` 收尾，尾部没有 `turn/end` 也闭合。

**实测**——`sessions` 列出本机 `.dsh-home` 里的历史（条数取决于本机历史，这里只截前三行，其余同理）：

```text
会话（27）
  id                                    live  persisted  标题
  e71ebd9b-a98d-4d70-badc-9051291f228d  no    yes        (无标题)
  info-mx01lblj                         no    yes        (无标题)
  info-mx01l8h7                         no    yes        (无标题)
```

`traj` 默认最近会话；本机最近的是上面那次冒烟（只建会话、没发消息，所以 0 turn）：

```text
trajectory e71ebd9b-a98d-4d70-badc-9051291f228d
   …（略）
     2 14:41:45.195  审批策略 ask
```

有真实对话时的 `traj` 长这样（留档，20 条事件、1 个 turn、10.0s、0 工具调用；turn 大纲与事件明细就是折叠后的结果）：

```text
trajectory e43912b2-d0c4-4eaa-a812-60608e941147
   …（略）
    19 16:57:33.938  turn 1 结束 (completed)
```

**机制**——三处容易看漏：

- `renderTrajectory` 渲染概览 / turn 大纲 / 事件明细，`--surface` 走 `readSurface()` 打印模型实际收到的折叠上下文；这里的「模型可见历史」是**日志按 `surfaceOp` 折叠后的模型可见消息序列**（只有 `system/message`、`user/message`、`assistant/message`、`tool/result` 四类，`replace` 过的节点已被顶替），与「事件明细」的差别是读者不同而非详略：明细按 seq 给运维看全部记账，可见历史按 model-history 顺序给模型看下一次请求要发的内容。概念拆解见 [D07 篇](../D07-dsh-trajectory-probe-demo/README.md) 第 5 节；
- `describeEvent()` 对扩展包事件（permission/preset 等）先按字符串比，再进核心 `SessionEvent` 的穷尽 switch；`renderSessionList()` 给 live / persisted 两列。

## 6 场景④：五个「挂上但没演」的包——离线场景

**考点** —— K16、K17、K18、K19、K20

装配清单里有五个包此前**没有任何场景或断言触达**，本示例给它们一条独立的离线入口 `pnpm run scenarios`（第五条入口，不往 `bin.ts` 里加分支，见 [K20]）：

| 包 | 装配行 id | 触发入口（官方路径） | 可观察输出 |
|:--|:--|:--|:--|
| `plan-mode` | `plan-mode` | `ctx.commands.execute(agent, '/plan')` → 下一 turn 的 `plan:policy` 提示段 → 脚本化适配器产出 `exit_plan_mode` 工具调用 → `user-questions/request` 回答 `Approve` | 请求里 `You are in plan mode` 的出现；`plan/mode` 事件 `active:true → false`；`plan` 投影 `{active,pending}`（当前 turn 的收尾请求仍带策略段，下一 turn 才消失） |
| `message-feedback` | `message-feedback` | `ctx.messageFeedback.put()` / `list()` / `delete()`（目标 id 取自日志的 `assistant/message`）；只服务 live session，释放 agent 后再读以 `session-not-found` 拒绝 | 五类失败码 `version-conflict` / `note-blank` / `note-too-large` / `target-not-found` / `session-not-found`；`feedback/*` 只进日志、不进模型可见历史 |
| `session-turn-outline` | `session-turn-outline` | `ctx.sessionProjections.getProjections(session, ['turnOutline'])` | 每个 turn 的 `{turn, seq, prompt, response}`；prompt 来自首条人类消息，response 在 `turn/end` 提交 |
| `session-projection-cache` | `session-projection-cache` | `ctx.sessionProjectionCache.write()` → `checkpointRowsForHeader(header)` | `storages/session_projcache/sessions/<id>.json` 落盘；turn 1 后 1 条、turn 2 后 2 条 `turnOutline`；缓存值 == live 读；同 id 不同 `createdAt` 被拒 |
| `session-title-first-prompt-llm` | `session-title-llm` | `ctx.sessionTitle.refresh(session)`（provider 由包自己在 `apply()` 里注册） | `session/title` 的 `source.kind='provider'`、`provider='session-title-first-prompt-llm'`；`session/title-llm-request` 的 `maxTokens=4096` 与标题 system 指令 |

**装配**——场景用**同一个** `bootChatDemo()` 起同一棵装配树，不新增装配行；脚本化路由在进程内注册，只存在于场景进程。

**驱动**——`src/scenarios/index.ts` 的取舍全在五处：同树启动、进程内注册路由、临时 home、`finally` 逆序释放、运行期建 agent：

```ts
  const demo = await bootChatDemo()
  const ctx = demo.ctx
  const adapter = new ScriptedLlmAdapter()
  const releaseAdapter = ctx.llm.registerAdapter([SCRIPTED_PROVIDER], adapter)
```

出处：`examples/D15-dsh-chat-demo/src/scenarios/suite.ts:248-254`（锚点 [K16] 在 :251）

（`SCRIPTED_PROVIDER` 就是 `scenario-scripted`。）配套：`DSH_CHAT_HOME` 指向 `mkdtemp()` 的临时目录，跑完 `rmSync`，不写示例 `.dsh-home`；`finally` 里 `releaseAdapter()` → `demo.dispose()` → 删临时目录。

**实测**（本机实跑，`pnpm run scenarios:bun` 除 `runtime = …` 一行外逐行一致）：

```text
runtime = node v26.13.1
   …（略）
SCENARIOS_OK packages=5
```

**机制**——三点刻意的取舍：

1. **脚本化路由不进装配清单**：所以 `pnpm run info` 的路由清单（`anthropic-compat,
   deepseek-official`）、工具目录与 `pnpm start` 的真实对话路径都保持原样；
2. **不是 `ctx.plugin()`**：注册适配器用的是 `ctx.llm.registerAdapter()`（服务 API），
   本示例「代码里零 `ctx.plugin()`」的结论不变；
3. **缺 key 也能跑**：五个场景全部离线；真实模型路径仍由 `pnpm start` 保持原有的
   fail-loud（缺 `LLM_API_KEY` 时调用期报错，不静默）。

**断言与反向验证**——`src/scenarios/five-packages.test.ts` 新增 5 条测试，与场景共用同一份 `runScenarioSuite()` 事实对象：场景里打印的数字，就是测试里钉住的数字（`pnpm test` 共 28 条）。逐包反向变红的对照：

| 改坏什么 | 变红的测试 |
|:--|:--|
| 不执行 `/plan` 命令 | plan-mode（投影停在 inactive、请求里没有提示段） |
| 第二次 `put` 改成同 rating | message-feedback（`updatedRating` 仍是 positive） |
| 第二个 turn 复用第一条提示词 | session-turn-outline（prompts 对不上） |
| turn 2 后不写缓存 | session-projection-cache（缓存行只到 turn 1） |
| 主会话换一条路由名 | session-title-first-prompt-llm（`route` 对不上） |

恢复后 28/28 全绿；仓库根 `node runtime/check-deprecated.mjs` 本目录 0 命中。

> `pnpm run test:bun` 会看到一条 `ptc-runtime ... stripTypeScriptTypes not found` 的启动警告：`bun test` 不经过 `runtime/run.mjs`，拿不到 `runtime/bun-preload.mjs` 的 shim（这正是 `info` 工具目录断言要抓的静默退化）。五包场景不依赖 PTC，断言照常通过；`scenarios:bun` 走 `run.mjs`，没有这条警告。

## 7 运行

前置：`pnpm install`（peer 冲突由 `pnpm-workspace.yaml` 的 `peerDependencyRules.allowedVersions` 放行：cordis 4.2.0、schemastery 3.20.0）。探针、测试、离线场景、会话回看全程不需要 key；真实对话复制 `.env.example` 为 `.env` 并填网关与 key。

```bash
cd examples/D15-dsh-chat-demo

# 安装与类型检查
pnpm install
pnpm run typecheck

# 启动探针：19 服务 + 27 工具
pnpm run info
pnpm run info:bun

# 单测：traj 折叠 6 + 适配器纯函数 13 + 护栏 4 + 五包场景 5
pnpm test
pnpm run test:bun

# 五个包的离线场景（脚本化适配器 + 临时 .dsh-home）
pnpm run scenarios
pnpm run scenarios:bun

# 交互式 REPL：真实对话需要 .env
pnpm start
pnpm run start:bun

# 会话回看
pnpm run sessions
pnpm run traj
```

真实对话的 `.env` 只有四个必填变量（模板见 [.env.example](.env.example)，已 gitignore）：

| 变量 | 作用 | 示例 |
|:--|:--|:--|
| `LLM_API_KEY` | 网关 key；缺它就 fail-loud | （空） |
| `LLM_BASE_URL` | Anthropic 兼容网关基地址（不含 `/v1/messages`） | `https://api.minimaxi.com/anthropic` |
| `LLM_VENDOR` | 供应商风格：`minimax`（回放 thinking 签名）/ `fuyao`（允许省略无签名 thinking） | `minimax` |
| `LLM_MODEL` | 模型名 | `MiniMax-M3` |

可选：`DSH_MODEL_PROVIDER` / `DSH_MODEL` 覆盖路由与模型，`DSH_PERMISSION_MODE` 切权限预设，`DSH_GUARDRAIL=0` 关掉护栏行做对照，`DEEPSEEK_API_KEY` 给 web 搜索（不填则搜索不可用、fetch 照常）。`bin.ts` 只在变量**未设置**时填入（见 [K7]）。

实测输出 = 第 3 节 `info` 块 + 第 4 节冒烟块 + 第 5 节 `sessions` / `traj` 块 + 第 6 节 `scenarios` 块，各自独立、互不重叠。`.env` 只读本目录；机制路径完全不受 key 影响。

关键数字：**89** 个装配条目（`cordis.patch.yml` 456 行文本）、**127** 个精确 pin 依赖、**19/19** 必检服务与 **27** 个工具、**28** 个测试（6 + 13 + 4 + 5）、**5** 个离线场景（`SCENARIOS_OK packages=5`）、**5** 个官方斜杠命令（/compact、/feedback、/goal、/permission、/plan）。真实对话一条 turn 是 **20** 条事件、0 次工具调用（留档）；缺 key 时 chat 启动照常、首次提问在调用期 fail loud。

留档：[probe-out-node.txt](probe-out-node.txt) / [probe-out-bun.txt](probe-out-bun.txt)、[chat-real-node.txt](chat-real-node.txt) / [chat-real-bun.txt](chat-real-bun.txt)、[chat-nokey-node.txt](chat-nokey-node.txt)、[traj-out-node.txt](traj-out-node.txt)、冒烟 [chat-smoke-node.txt](chat-smoke-node.txt) / [chat-smoke-bun.txt](chat-smoke-bun.txt)。

## 8 文件与验证

```text
D15-dsh-chat-demo/
├── cordis.yml               # []：装配全在 patch
├── cordis.patch.yml         # 装配清单（第 2 节有分组）
├── package.json             # 127 deps + 3 dev，全部精确 pin；13 个 scripts
├── tsconfig.json            # 只做类型检查，不产出 JS
├── pnpm-workspace.yaml      # allowBuilds + peerDependencyRules，不声明 packages
├── .gitignore               # node_modules/ + .dsh-home/ + .env
├── .env.example             # 真实对话所需变量模板
├── chat-*.txt               # 实测留档：真实对话 / 冒烟 / 缺 key（Node + Bun）
├── probe-out-*.txt          # 启动探针留档（Node + Bun）
├── traj-out-node.txt        # trajectory 回看留档
├── runtime/                 # 迷你双运行时层（自包含，不依赖根工程）
│   ├── run.mjs              # Node/Bun 调度器（118 行，:bun 脚本全走这里）
│   ├── bun-preload.mjs      # 两条 Bun 缝的加载期修补（95 行）
│   └── lib/{bun-shim.mjs,spawn.mjs}   # stripTypeScriptTypes 实现 182 行；BUN_OPTIONS 注入 78 行
└── src/
    ├── boot.ts              # bootChatDemo + TEMP 探针 + .dsh-home（189 行）
    ├── services.ts          # 服务类型增强的一次性集中 import（43 行）
    ├── cli/                 # bin / repl / traj / term
    ├── scenarios/           # 五包离线场景：index / scripted / suite / 五包测试
    └── plugins/
        ├── anthropic-compat/   # 适配器副本（618 行，含 13 个纯函数测试）
        └── safety-guardrail/   # 护栏副本（152 行，含 4 个测试）
```

四处值得单独说的实现细节：

- **`src/boot.ts` 的 TEMP 探针**：Windows 沙箱跑命令前要 `mkdtempSync(join(tmpdir(), 'dsh-'))` 再给该目录加 ACL，这一步要求**父目录**有 WRITE_DAC/WRITE_OWNER；TEMP 被指到无权限目录时沙箱报 `sandbox-local windows-acl temp grant materialization failed`。修法是让本进程用一个可写的临时根，且**只在默认临时根不可用时**才改——探针直接调沙箱自己的 `AclWriteGrant` API（icacls 只碰 DACL，会给假阳性），`DSH_CHAT_TEMP=keep` 可禁用。
- **`src/services.ts`**：cordis 的服务声明是 `declare module` 形式，只有 import 了那个包 TypeScript 才看得到 `ctx.xxx`；运行时由 patch 提供，编译期由这一个文件集中引入，避免每个文件各写一遍。
- **`src/cli/bin.ts` 的 `.env` 解析**：不引 dotenv，自己解析（只有 `KEY=VALUE` 与 `#` 注释两种形态，值两侧成对引号剥离），与 [llm-adapter 篇](../D04-dsh-llm-adapter-demo/README.md) 的 `dsh-llm-adapter/src/env.ts` 同源约定——改一边必须同步另一边。
- **`runtime/` 三件套**：`run.mjs` 版本门槛 Node ≥22.18 / Bun ≥1.4.4，Windows 认 `bun.exe` 与 `bun.cmd` 两种形态；`bun-preload.mjs` 修两条缝（ptc-runtime 的 `node:module` 精确替换，不匹配就 emitWarning；runner 入口补回被 Bun 吞掉的 `--`）；`lib/bun-shim.mjs` 用 `Bun.Transpiler` 实现 `stripTypeScriptTypes` 并保留上游依赖的 35 字节前缀 / `\n}` 后缀；`lib/spawn.mjs` 注入 `BUN_OPTIONS`、清掉继承的 NODE_OPTIONS/BUN_OPTIONS、路径转义与 `.cmd` 回退。

按顺序验证（命令见第 7 节；真实对话那一步先复制 `.env.example` 为 `.env` 并填 key，再跑 `pnpm start` 与 `pnpm run traj`）。

本示例完全自包含：会话、存储、凭据都落在本目录 `.dsh-home/`（gitignored），刻意不继承外层 shell 的 `DSH_HOME`；确实要共享时用 `DSH_CHAT_HOME` 显式指定。机制路径（info / sessions / traj / test / scenarios / 冒烟）不依赖任何环境变量、端口或外部服务；真实对话只多一个本目录 `.env`。

## 9 延伸阅读

装配方式与 patch 层语义见 [boot 篇](../D01-dsh-boot-demo/README.md)；适配器本体（Config schema 8 字段、5 个导出纯函数、每次请求解析凭据）见 [llm-adapter 篇](../D04-dsh-llm-adapter-demo/README.md)；护栏的判决优先级与脱敏规则见 [guardrail 篇](../D14-dsh-guardrail-demo/README.md)；trajectory 的折叠纯函数与读取面见 [trajectory 篇](../D07-dsh-trajectory-probe-demo/README.md)；会话落盘与格式迁移见 [session 篇](../D06-dsh-session-demo/README.md)。

## 10 本篇不覆盖

### 10.1 「装配 ≠ 覆盖」：12 个挂上但未演的行

装配清单里有 12 行在本示例**没有**场景或断言触达。这里逐行给出行为落点：5 行由第 6 节的新场景覆盖，其余各行指向真正演示该行为的示例——没有一行留在沉默状态。

| 行（`cordis.patch.yml`） | 本示例的现状 | 行为落点 |
|:--|:--|:--|
| `llm-retry` | 装配；真实模型路径会经过，缺 key 时不触达 | [reliability 篇](../D20-dsh-reliability-demo/README.md)：注入失败序列，断言重试次数与退避 |
| `tool-call-timeout-policy` | 装配 | [reliability 篇](../D20-dsh-reliability-demo/README.md) 超时场景；[guardrail 篇](../D14-dsh-guardrail-demo/README.md) 对照 |
| `compaction-basic` / `compaction-image-offload` | 装配（自动压缩按 token 压力触发，本示例没有可复现的压力源） | [reliability 篇](../D20-dsh-reliability-demo/README.md) 三 provider 对照；上下文计量见 [context 篇](../D03-dsh-context-demo/README.md) |
| `session-checkpoint-policy` | 装配（请求前 / 顶层派发前 flush） | [session 篇](../D06-dsh-session-demo/README.md)：会话落盘与恢复；本示例只演读侧（`traj`） |
| `message-feedback` | **第 6 节 [2/5] 场景 + 测试** | 本文件 |
| `repeat-tool-reminder` | 装配（阈值 3/5/8） | [guardrail 篇](../D14-dsh-guardrail-demo/README.md)：连击触发两级提醒 |
| `session-projection-cache` | **第 6 节 [4/5] 场景 + 测试** | 本文件 |
| `session-turn-outline` | **第 6 节 [3/5] 场景 + 测试** | 本文件 |
| `plan-mode` | **第 6 节 [1/5] 场景 + 测试** | 本文件 |
| `session-title-first-prompt-llm` | **第 6 节 [5/5] 场景 + 测试** | 本文件 |
| `authorization` | 仅装配；凭据跟随会话选择，本示例没有授权面 | [storage 篇](../D13-dsh-storage-demo/README.md) 凭据解析（`credentials.resolve`）；授权/账号本身本仓暂无示例（仓库 TODO §1.2） |
| `invariants` | 装配；`info` 的 19 必检服务之一 | [boot 篇](../D01-dsh-boot-demo/README.md) 装配与服务在场；本示例 `info` 断言它在场 |

> 口径：TODO §4 的「0 次」按源码符号计数（`messageFeedback`、`projectionCache`、`turn-outline`、`planMode` 等）。本节 5 行在 `src/scenarios/` 里有真实调用与断言，其余行只保留装配——这是**选择**，不是遗漏。

### 10.2 本示例刻意不演示的部分

- **真实模型语义**：重试/退避、`Retry-After`、流式 reasoning 的厂商差异都只在真实对话里顺带经过，没有故障注入；见 [reliability 篇](../D20-dsh-reliability-demo/README.md) 与 [llm-adapter 篇](../D04-dsh-llm-adapter-demo/README.md)。
- **宿主 / 产品面**：`host-webserver`、`api-gateway`、`typert`、`settings`、`acp`、`preset`/`bundle`、LSP、终端持久会话、Python SDK——装配清单里刻意没有这些行（第 2 节），覆盖情况见仓库 TODO §1.2。
- **scope**（`dsh-scope`）：本示例只有 agent scope 的擦边用法，没有 `Scoped<T>` / `scopeTarget` 场景，见 [scope 篇](../D17-dsh-scope-demo/README.md)。
- **会话格式迁移**与 `session-telemetry` 后端：见 [session 篇](../D06-dsh-session-demo/README.md)；**工具管线三个事件与 `toolOrder`**：见 [tool-pipeline 篇](../D02-dsh-tool-pipeline-demo/README.md)；**审批/提问的更多形态**：见 [hitl 篇](../D08-dsh-hitl-demo/README.md)。
- **五包之外的扩展点**：subagent 的另外几个 driver、deliverables/workspace、hooks/extensions 组、MCP 之外的 ACP——都没有在本示例落地。
- **`info` 探针**断言的是「装配在场 + 工具目录」，不校验行为；行为校验在 `pnpm test` 与 `pnpm run scenarios`。

## 11 小结

这个示例验证了五件事：

- 一个能用的 dsh 终端 = 89 个声明式装配条目 + 两份自写插件副本 + 一层 REPL/回看 CLI；服务树本身一行手工接线都没有。
- rc.1→rc.3 的三处行为差（peer 安装、默认路由注入、`wait_agent`）都在入口层消化，装配清单与探针判据随之演进——探针判据要跟着版本走。
- 双运行时的差异被限制在 `runtime/` 三件套里，业务代码对 Bun 零感知；静默退化（27→26）只有硬断言抓得住。
- **装配 ≠ 覆盖**：挂上不等于演过行为。五个包靠一条离线场景入口落到可观察输出（第 6 节），12 行逐行给出行为落点（§10.1）——剩下的不是「沉默」，是写明去哪看。
- 完全独立是有代价的：127 个依赖、两份插件副本、一套自带 runtime——拷走即用，改一处不波及兄弟示例。

兄弟示例：[llm-adapter 篇](../D04-dsh-llm-adapter-demo/README.md)（适配器本体）、[guardrail 篇](../D14-dsh-guardrail-demo/README.md)（护栏本体）、[trajectory 篇](../D07-dsh-trajectory-probe-demo/README.md)（trajectory 机制）、[session 篇](../D06-dsh-session-demo/README.md)（会话落盘）、[boot 篇](../D01-dsh-boot-demo/README.md)（装配方式）。
上一篇：[D14 · dsh 的 guardrail 示例](../D14-dsh-guardrail-demo/README.md) ｜ 下一篇：[D16 · dsh 的流式性能与 token 统计示例](../D16-dsh-perf-metrics-demo/README.md)
