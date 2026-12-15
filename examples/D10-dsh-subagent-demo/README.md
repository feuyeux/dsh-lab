# D10 · dsh 的委派示例

本示例演示 agent 怎么把工作委派给子 agent：spawn 与 fork 两条进程内通道、会话头归属、真实 `subagent` 工具激活子 agent 跑完自己的 turn、深度预算；最后补上四个外部 driver（`acp` / `claude-code` / `codex` / `dsh-sdk`）的注册面与**能力探测失败路径**——这一簇是本篇附带的能力探测，不属于委派主线（见 §7）。工具与脚本化适配器都在 `cordis.patch.yml` 里声明，代码里没有一处 `ctx.plugin()`。

前五个场景离线、不需要 key；第六个只做依赖探测，不启动外部进程、不发网络请求。Node 与 Bun 正文逐行一致（仅首行 runtime 标识与命令回显不同）。

![D10 · dsh 委派示例的代码逻辑：委派工具 → provider → 子 agent](diagrams/delegation-flow.svg)

交互版：[delegation-flow.html](diagrams/delegation-flow.html) · IR 源：[delegation-flow.architecture.json](diagrams/delegation-flow.architecture.json)

> **先跑起来**
>
> ```bash
> cd examples/D10-dsh-subagent-demo
> pnpm install
> pnpm start          # 打印 S1–S6 六段实测（首行 runtime = node v26.13.1），末行 SUBAGENT_OK
> ```
>
> **学完你能** —— 分清 spawn 与 fork 两条委派通道的会话语义差别，并能自己判断一个子 agent 能不能续跑、能不能再往下派。
> **前置** —— 先读 [D05 · dsh 的 agent 循环示例](../D05-dsh-agent-loop-demo/README.md)（turn 怎么跑、子 agent 的 turn 跑在哪）；本篇全部场景离线，**不需要 key**。

> **引用口径**：本文的 `文件:行号` 指本仓只读快照——dsh 侧 `sources/deepseek-harness`（dsh-v0.3.0-rc.2），cordis 侧 `sources/cordis`（v4.0.0-rc.15）；本示例自身代码按 `src/**` 引用。文中 `dsh-subagent-acp/src/index.ts:58` 一类写法指 `sources/deepseek-harness/packages/subagent/subagent-acp/src/index.ts` 的第 58 行。升级依赖后行号会漂，一律按符号名找。

## 0 知识点清单

本篇 十三 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 一个包装一个 provider 一个工具：同一个包配两次才有两个工具，`inheritsParentContext` 区分两条通道 | 第 2 节 · `src/index.ts:94` |
| K2 | 工具枚举前先 `.sort()`：Bun 的 Map 迭代序与 Node 不同，不排序则双运行时无法逐行对比 | 第 2 节 · `src/index.ts:85` |
| K3 | spawn 的子身份落在会话头元数据（`origin` / `delegationDepth`），没有 `parentAgent` 字段 | 第 3 节 · `src/index.ts:110` |
| K4 | fork 的 seed 是**复制**不是引用，`inheritedEventCount` 精确记录继承长度 | 第 4 节 · `src/index.ts:142` |
| K5 | 自称继承却拿不出前缀是自相矛盾：设了 `isSeeded` 却不给 `seed`，会话构造直接失败 | 第 4 节 · `src/index.ts:140` |
| K6 | 委派工具立即返回 `activation`，子在后台跑自己的会话与 turn | 第 5 节 · `src/index.ts:172` |
| K7 | 归属有两套：会话头元数据（持久）与 manager 激活（运行期 `rootOf()`） | 第 5 节 · `src/index.ts:194` |
| K8 | 深度预算由 provider 执行，超限直接变成模型可见的工具错误 | 第 6 节 · `src/index.ts:207` |
| K9 | 注册面 ≠ 能力面：注册期不检查外部依赖，缺什么要到第一次 `start()` 才暴露 | 第 7 节 · `src/index.ts:239` |
| K10 | 探测提前：只读文件系统、`PATH`、env 与模块解析，不 spawn、不发网络请求 | 第 7 节 · `src/drivers.ts:432` |
| K11 | `probeExternalDriver()` 永不抛错，`requireExternalDriver()` 才抛（指到第一个缺失项） | 第 7 节 · `src/drivers.ts:115` |
| K12 | 绝不回落进程内 provider：`fallback: 'none'` 是显式契约，错误码 `D10_<DRIVER>_<ITEM>_MISSING` | 第 7 节 · `src/index.ts:258` · `src/drivers.ts:117` |
| K13 | 装配全在 patch 清单：`boot()` 读两份 YAML 建树，代码里没有一处 `ctx.plugin()` | 第 8 节 · `src/index.ts:56` |

## 1 机制：通道差在会话层，归属与预算在运行期层

| 通道 | provider | 会话语义 | 适合 |
|:-----|:---------|:---------|:-----|
| spawn | `subagent-spawn-in-process` | 子从零开始，独立上下文 | 分头查资料 / 改文件 |
| fork | `subagent-fork-in-process` | 子继承父会话前缀（seed） | 接着我这条线索往下做 |

本篇只盯两件事：**通道怎么选**（spawn / fork 的会话语义差别），以及委派链上**谁是谁的子**、**能派多深**。27 行最小树的包表、依赖链与两条硬约束见 [§9 文件与验证](#9-文件与验证)。

（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

## 2 场景①：一个包装配两次 = 两个工具、两条 provider

**考点** —— K1、K2

**装配**——`subagent` 运行时 + 两条进程内 provider + 同一个 `tool-subagent` 包挂两次：

```yaml
    # 委派运行时：maxDepth 是 volatile 配置，默认 1（子 agent 不能再委派）。
    - id: subagent
      name: '@deepseek-ai/dsh-subagent'
      config:
        maxDepth: 1

    # 两条进程内 provider：spawn 从零开始，fork 继承父会话前缀。
    - id: subagent-spawn
      name: '@deepseek-ai/dsh-subagent-spawn-in-process'
      config:
        providerName: spawn

    - id: subagent-fork
      name: '@deepseek-ai/dsh-subagent-fork-in-process'
      config:
        providerName: fork

    # 同一个 tool-subagent 包装配两次：一次 spawn 一次 fork，各注册一个工具。
    - id: tool-subagent
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: spawn
        toolName: subagent

    - id: tool-subagent-fork
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: fork
        toolName: subagent_fork

    # ── 四个外部 driver 的注册面（只注册，不 spawn）────────────────────────
```

出处：`examples/D10-dsh-subagent-demo/cordis.patch.yml:73-103`

**驱动**——工具名从 `ctx.tools.getAll()` 读，provider 的能力位直接读：

```ts
const names = ctx.tools.getAll().map(schema => schema.name)
const delegationTools = names.filter(name => name === 'subagent' || name === 'subagent_fork').sort()
console.log(`委派工具：${delegationTools.join(', ')}`)
assert(delegationTools.length === 2, '两个委派工具都应当注册')
for (const providerName of ['spawn', 'fork']) {
  const provider = ctx.subagents.getProvider(providerName)
  if (provider === undefined) throw new Error(`断言失败：provider ${providerName} 未注册`)
  console.log(`provider ${providerName}：inheritsParentContext=${provider.inheritsParentContext}，depthLimit=${provider.capabilities.depthLimit}`)
}
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:84-100`（锚点 [K2] 在 :85 · [K1] 在 :94）

**实测**：

```text
=== S1 委派工具与 provider ===
委派工具：subagent, subagent_fork
provider spawn：inheritsParentContext=false，depthLimit=true
provider fork：inheritsParentContext=true，depthLimit=true
```

**机制**——`tool-subagent` 是「一个包装、一个 provider、一个工具」，装配两次才有两个工具；`inheritsParentContext` 区分两条通道的会话语义，`depthLimit` 表示这个 provider 能执行深度预算。工具枚举前先 `.sort()`：Bun 的 Map 迭代序与 Node 不同，不排序则双运行时输出无法逐行对比。

## 3 场景②：spawn——身份落在会话头

**考点** —— K3

**装配**——不新增行：沿用上表的 `subagent` 与 `subagent-spawn`。

**驱动**——registry 直建子 agent，再读两边的会话头：

```ts
const child = await ctx.agents.create({
  sessionId: SessionId(`subagent-s2-child-${suffix}`),
  // rc.3 的子 agent 身份落在会话头元数据：origin + delegationDepth。
  meta: { cwd: process.cwd(), origin: 'subagent', delegationDepth: 1 },
})
const childHeader = await ctx.sessionQuery.readSession(child.agent.id)
const parentHeader = await ctx.sessionQuery.readSession(handle.agent.id)
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:107-118`（锚点 [K3] 在 :110）

**实测**：

```text
=== S2 spawn：独立子 agent ===
子 agent 已创建：会话头 origin=subagent，delegationDepth=1，父 origin=(无)，注册表可见=true
子 agent 与父 agent 已释放
```

**机制**——0.3.0-rc.2 的 `agents.create()` 没有 `parentAgent` 字段，也没有 `roots()` 枚举 API：子 agent 身份就是**会话头元数据** `{ origin: 'subagent', delegationDepth: 1 }`。父会话没有 origin，子是 `subagent`；深度记在会话头里，可回放、可审计。注意这是 registry（`ctx.agents` 注册表）直建，运行期没有 owner——`rootOf()` 认不出它（见场景 ④ 的对比）。

## 4 场景③：fork——seed 是复制，不是引用

**考点** —— K4、K5

**装配**——不新增行：沿用 `subagent-fork`。

**驱动**——先让父会话跑一个真实 turn，才有前缀可继承：

```ts
parent.followup(userMsg('统计一下这段文本的词数'))
await parent.whenIdle()
const parentSnapshot = await ctx.sessionQuery.readSession(parent.id)
console.log(`父会话事件数：${parentSnapshot.events.length}`)

const forked = await ctx.agents.create({
  sessionId: SessionId(`subagent-s3-fork-${suffix}`),
  meta: {
    cwd: process.cwd(),
    parentSession: parent.id,
    isSeeded: true,
    origin: 'subagent',
    delegationDepth: 1,
  },
  seed: parentSnapshot.events,
  inheritedEventCount: parentSnapshot.events.length as never,
})
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:134-155`（锚点 [K5] 在 :140 · [K4] 在 :142）

**实测**：

```text
=== S3 fork：继承父会话前缀 ===
父会话事件数：17
fork 事件数：18，继承前缀：17，前缀逐条同型：true
```

**机制**——`18 = 17 + 1`：fork 不是引用父会话，而是把前缀**真实复制**进子会话日志，`inheritedEventCount` 精确记录继承长度，前缀可回放、可审计。设了 `isSeeded` 却不给 `seed`，会话构造直接失败——自称继承却拿不出前缀是自相矛盾的。

## 5 场景④：真实委派工具

**考点** —— K6、K7

**装配**——不新增行：`tool-subagent` 行（`provider: spawn`、`toolName: subagent`）已在场景 ① 装配。

**驱动**——走完整工具管线，子在后台跑，随后回溯归属：

```ts
const delegHandle = await makeAgent('s4', 'delegator')
let child: Agent
{
  const parent = delegHandle.agent
  const started = await callTool(ctx, 'subagent', {
    description: '统计词数',
    prompt: '统计一下这段文本的词数，然后给出结论。',
  }, parent)
  const value = started.value as { kind?: string; name?: string } | undefined
  console.log(`工具返回：isError=${started.isError}，kind=${value?.kind}，name=${value?.name}，${preview(started.content, 160)}`)
  assert(!started.isError && value?.kind === 'activation', '委派工具应当返回 activation')

  const found = ctx.agents.list().find(agent => String(agent.id) !== String(parent.id))
  if (found === undefined) throw new Error('断言失败：子 agent 未出现在注册表里')
  child = found
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:167-184`（锚点 [K6] 在 :172）

```ts
  const root = ctx.subagents.rootOf(child)
  console.log(`rootOf(子)===父：${root === parent}`)
  assert(root === parent, 'rootOf 应当回溯到父 agent')
}
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:194-200`（锚点 [K7] 在 :194）

**实测**：

```text
=== S4 真实 subagent 工具 ===
工具返回：isError=false，kind=activation，name=agent-1，started subagent agent-1
子 agent 跑完：事件 18 条，turn × 1，tool/call × 1
rootOf(子)===父：true
```

**机制**——工具立即返回 `{ kind: 'activation', name: 'agent-1' }`，不等子跑完；子继承父的兼容模型路由（这里是 `lab-scripted / delegator`），跑完**自己的**会话与 turn（18 条事件、1 个 turn、1 次 tool/call），父子会话完全独立。归属有两套，别混用：工具激活的子是 **manager 管理的激活**（manager = 委派运行时里管激活与归属的那一层，`ctx.subagents` 就是它的门面），`rootOf()` 能沿委派链回溯到父；场景 ② 那种 registry 直建的子没有运行期 owner，`rootOf()` 会抛 `UNAUTHORIZED`。

## 6 场景⑤：深度预算

**考点** —— K8

**装配**——不新增行：`subagent` 行的 `maxDepth: 1`（volatile 配置，默认就是 1）。

**驱动**——让深度 1 的子 agent 再委派一次：

```ts
console.log(`subagents.resolveMaxDepth() = ${ctx.subagents.resolveMaxDepth()}`)
const blocked = await callTool(ctx, 'subagent', {
  description: '再委派一层',
  prompt: '试着再委派一个子 agent。',
}, child)
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:205-212`（锚点 [K8] 在 :207）

**实测**：

```text
=== S5 深度预算 ===
subagents.resolveMaxDepth() = 1
深度 1 再委派：isError=true，Error: subagent depth 2 exceeds maxDepth 1
```

**机制**——预算由 **provider** 在每次委派时执行，不是工具层的建议：深度 1 的子再委派 → 深度 2 超过 `maxDepth 1`，拒绝直接变成模型可见的工具错误（`isError=true`）。

## 7 场景⑥：外部 driver——注册面 ≠ 能力面（本篇附带的外部能力探测）

**考点** —— K9、K10、K11、K12

**装配**——`subprocess` 服务 + 四个 driver 各注册一个 provider，全部只注册、不 spawn：

```yaml
    # 它们都注入 subprocess 服务；注册 provider 本身不启动任何进程。
    - id: subprocess
      name: '@deepseek-ai/dsh-subprocess-local'

    # ACP：command 是必填能力（每次运行 spawn 的 ACP 子 agent），args/env 由部署方给。
    - id: subagent-acp
      name: '@deepseek-ai/dsh-subagent-acp'
      config:
        providerName: acp
        command: dsh
        args: ['--profile', 'acp']
        env:
          DSH_HOME: !!js dshHomePath('acp-child-home')
          DEEPSEEK_API_KEY: !!js process.env.DEEPSEEK_API_KEY ?? ''

```

出处：`examples/D10-dsh-subagent-demo/cordis.patch.yml:104-117`

四行的区分点：`acp` 的 `command: dsh` 与 `args/env` 由部署方给；`claude-code` 只有 `permissionMode`（CLI 来自平台载荷）；`codex` 同样只有 `permissionMode`（命令固定为包内 wrapper）；`dsh-sdk` 需要 `profile`、绝对 `dshHome` 与子进程 env。

**驱动**——先探测，缺什么就抛带错误码的 `DriverCapabilityError`：

```ts
const provider = ctx.subagents.getProvider(driver)
if (provider === undefined) throw new Error(`断言失败：${driver} provider 应当注册`)
const capabilities = provider.capabilities
console.log(
  `${driver}：provider=已注册，capabilities(agentOptions=${capabilities.agentOptions}, `
  + `agentPreset=${capabilities.agentPreset}, outputSchema=${capabilities.outputSchema}, `
  + `depthLimit=${capabilities.depthLimit})，inheritsParentContext=${provider.inheritsParentContext}`,
)
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:239-248`（锚点 [K9] 在 :239）

```ts
const report = probeExternalDriver(driver, config(provider !== undefined))
try {
  requireExternalDriver(report)
  available += 1
  // 探测成功也不启动真实外部调用：本示例只证明部署面齐备。
  console.log(`${driver}：可用（${report.endpoint}）→ 跳过真实调用（不 spawn 子进程）`)
} catch (error: unknown) {
  if (!(error instanceof DriverCapabilityError)) throw error
  unavailable += 1
  console.log(`${driver}：不可用 ${error.message}`)
}
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:249-261`（锚点 [K12] 在 :258）

**实测**：

```text
=== S6 四个外部 driver 的能力探测 ===
acp：provider=已注册，capabilities(agentOptions=false, agentPreset=false, outputSchema=false, depthLimit=false)，inheritsParentContext=false
   …（略）
dsh-sdk：不可用 dsh-sdk 能力探测失败 [D10_DSH_SDK_CREDENTIAL_MISSING]：缺少 DEEPSEEK_API_KEY（子运行时 deepseek-official 路由的凭据）（DEEPSEEK_API_KEY 未设置）；不会回落到 spawn/fork in-process provider
外部 driver：4 个，可用 1，不可用 3；失败均为显式错误，未回落 in-process
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 25–34 行）

**机制**——`ctx.subagents.registerProvider()` 只登记「名字 + 能力位 + `start()`」，四个包都不在注册期检查外部依赖：

- `acp`：`command` 是 schemastery 必填项但只校验非空字符串（`dsh-subagent-acp/src/index.ts:58`），真正的 spawn 在 `start()`（同包 `packages/subagent/subagent-acp/src/run.ts:348` 的 `spec.spawn({...})`）。
- `claude-code`：CLI 来自 `@anthropic-ai/claude-agent-sdk` 的平台载荷，包 README 明确「不回退宿主 `claude`」，载荷缺失到第一次 `query()` 才报（阶段名 `query-start`，`dsh-subagent-claude-code/src/run.ts:63`）。
- `codex`：`codexAppServerArgv()` 固定为 `process.execPath` + `@openai/codex` 的 `bin.codex` + `app-server --stdio`（`dsh-subagent-codex/src/run.ts:135-137`），wrapper 缺失要到 `initialize` 才报。
- `dsh-sdk`：插件加载期只校验 `dshHome` 绝对与显式 `dshBin` 存在（`dsh-subagent-dsh-sdk/src/index.ts:16,72`），stdio JSON-RPC 握手在 `start()`。

这些 run 层诊断能告诉你是哪个阶段失败，但不会告诉你缺的是 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 还是 `DEEPSEEK_API_KEY`——所以 `src/drivers.ts` 把探测提前（只读探测，见下表）。

| driver | 必需能力（按检查顺序） | 探测方式 | 本机结果 |
|---|---|---|---|
| `acp` | `command` 可执行文件；`@agentclientprotocol/sdk` | `PATH` 查找 `dsh`；从 driver 包解析协议客户端 | **可用**（`dsh` 在 PATH） |
| `claude-code` | Agent SDK 平台载荷；Claude 凭据 | 从 SDK 入口解析平台包并检查 `claude` 文件；查 `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` / `~/.claude/.credentials.json` | 不可用：载荷在，凭据不在 |
| `codex` | `@openai/codex` 的 `bin.codex`；Codex 凭据 | 读包清单的 `bin.codex` 并检查 wrapper；查 `OPENAI_API_KEY` / `CODEX_API_KEY` / `~/.codex/auth.json` 非空 | 不可用：wrapper 在，auth 文件为空 |
| `dsh-sdk` | `@deepseek-ai/dsh` 的 `bin.dsh`；`@deepseek-ai/dsh-sdk-client`；绝对 `dshHome`；`DEEPSEEK_API_KEY` | 解析 dsh 包清单并检查 `lib/bin.js`；`isAbsolute(dshHome)`；查子运行时 key | 不可用：CLI / 协议 / home 都在，key 缺 |

「本机结果」是 2026-11-28 在 macOS arm64 的实测：宿主 `dsh` / `claude` / `codex` 三个 CLI 都在 `PATH`，但外部 driver 不认宿主 CLI——Claude Code 认平台载荷、Codex 认包内 wrapper；凭据方面只有 `acp` 不需要（子 agent 的 auth 归 child 所有）。换一台有 key 的机器，同样的代码会打印「可用 → 跳过真实调用」。

各 driver 的错误码组合：`acp` → `COMMAND` / `PROTOCOL`；`claude-code` → `PAYLOAD` / `CREDENTIAL`；`codex` → `BIN` / `CREDENTIAL`；`dsh-sdk` → `PROTOCOL` / `BIN` / `HOME` / `CREDENTIAL`。

失败语义四条，逐条拆开：

1. **错误码格式**：`D10_<DRIVER>_<ITEM>_MISSING`——`<DRIVER>` ∈ `ACP`/`CLAUDE_CODE`/`CODEX`/`DSH_SDK`，`<ITEM>` ∈ `PROVIDER`/`PACKAGE`/`COMMAND`/`PROTOCOL`/`PAYLOAD`/`CREDENTIAL`/`BIN`/`HOME`。
2. **`probeExternalDriver()` 永不抛错**：只返回一份报告，含 `available` / `missing[]` / `fallback: 'none'`。
3. **`requireExternalDriver()` 才抛错**：对第一个缺失项抛 `DriverCapabilityError`，`message` 含缺失项、观测事实与「不会回落到 spawn/fork in-process provider」。
4. **主程序只 `try/catch` 打印**：**没有一条路径会改走 `getProvider('spawn')` 或 `('fork')`**。

`src/drivers.test.ts` 的五条用例（Node 与 Bun 同一组）逐一复现上表的缺失分支与成功分支；把 `requireExternalDriver()` 的 `throw` 改成直接 `return`，四条会同时变红。

## 8 运行

```bash
cd examples/D10-dsh-subagent-demo
pnpm install             # @deepseek-ai/* 依赖（含自动安装的 peer）
#
pnpm start               # Node：六场景全离线，末行 SUBAGENT_OK
pnpm run start:bun       # Bun：不挂 ptc，外部 driver 只注册不 spawn，正文逐行一致
#
pnpm run typecheck       # tsc --noEmit
pnpm test                # 四条「缺依赖 → 明确报错」+ 一条成功分支
pnpm run test:bun        # 同一组断言在 Bun 下复跑
```

`pnpm start` 直接跑 `src/index.ts`（`node --import tsx/esm`），没有构建步骤。 （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

**考点** —— K13

装配入口就是官方 `boot()`：它读两份 YAML 建服务树，委派栈与四个外部 driver 的注册面全在 patch 清单里，场景代码只驱动运行时：

```ts
const ctx = await boot(
  'dsh-subagent-demo', CONFIG,
  loadOverlayPatches('dsh-subagent-demo', PATCH),
  undefined, BASE_URL,
)
```

出处：`examples/D10-dsh-subagent-demo/src/index.ts:58-62`（锚点 [K13] 在 :56）

S6 的能力探测读 `PATH` 与凭据环境变量，缺了只报告、不中断——换机器时那一节的「可用 1 / 不可用 3」会变。

## 9 文件与验证

```text
D10-dsh-subagent-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 依赖、双运行时脚本；tsconfig 只做类型检查
├── cordis.yml            # []：根配置留空
├── cordis.patch.yml      # 二十七行最小树：底座 11 + 委派栈 11 + driver 注册面 5
└── src/
    ├── index.ts          # 六场景主程序：boot() + 两条通道 + 归属与预算 + 外部 driver 探测
    ├── drivers.ts        # 四个 driver 的能力探测与 D10_* 错误码
    ├── drivers.test.ts   # 四条「缺失 → 明确报错」+ 一条成功分支
    ├── tools.ts          # callTool 单次调用封装（与 hitl-demo 逐字相同）
    └── plugins/          # word-count（与 tool-pipeline-demo 逐字相同）｜scripted-adapter（与 agent-loop-demo 逐字相同）
```

前置条件：Node 22.18 以上（本文用 26.13.1 验证）或 Bun 1.4.5 以上。cordis fork 的 .ts 由 tsx 加载（`start:bun` 走 Bun 原生转译）。本目录就是完整工程，拷到任何位置都能独立安装运行；机制场景不依赖环境变量、端口或外部服务。

验证：`pnpm start` 打印 S1～S6 六段、末行 `SUBAGENT_OK`，与第 2～7 节实测逐段一致；`pnpm run start:bun` 除 runtime 标识外正文相同；`pnpm run typecheck` 无输出；`pnpm test` 与 `pnpm run test:bun` 各 5 条全绿；仓库根 `node runtime/check-deprecated.mjs` 本目录 0 命中。

## 10 延伸阅读

四个 driver 的真实生命周期以各包源码为准：[`sources/deepseek-harness/packages/subagent/subagent-{acp,claude-code,codex,dsh-sdk}/src/`](../../sources/deepseek-harness/packages/subagent) 下的 `index.ts`（注册与配置校验）与 `run.ts`（`start()` 之后的进程与协议）；本示例的探测逻辑在 `src/drivers.ts`。工具管线本身见 [dsh-tool-pipeline-demo](../D02-dsh-tool-pipeline-demo/README.md)，会话读取面与持久化见 [dsh-session-demo](../D06-dsh-session-demo/README.md)。

## 11 本篇不覆盖

- **真实外部调用**：不实际 spawn ACP / Claude Code / Codex / DSH SDK 子进程，不验证鉴权、配额、模型选择、计费、超时与子进程清理。探测可用也跳过；本仓暂无对应示例。
- **每个 driver 的工具绑定**：没有为四个 driver 各挂一个 `tool-subagent`（那需要 `toolName` + `maxDepth: provider-managed`，并会真的启动外部进程）；本示例只注册 provider。
- **凭据有效性**：只检查 key / auth 文件「存在」，不验证能否通过远端鉴权；不读 macOS Keychain，也不检查 Codex 平台 vendor 二进制的完整性。
- **ACP 子 agent 自身的鉴权**：ACP driver 只证明 `command` 与协议客户端可用；子 agent 的 auth 是 child-owned，`acp` 因此在本机被判「可用」。
- **外部 driver 的续接/恢复**：四个 driver 都是一次性 external activation；continuable 只覆盖进程内 spawn（本示例 S2/S3 与 [dsh-session-demo](../D06-dsh-session-demo/README.md)）。
- **`tool-subagent-control`、子 agent 枚举/中断/发消息**：属于控制面，不在本示例。
- **平台差异**：探测在 macOS arm64 实测；Windows 的 `PATHEXT` 与平台包名分支已写进 `src/drivers.ts`，但未在 Windows 实跑。

## 12 小结

六件事：**通道差在会话层**——spawn 独立上下文、fork 复制 seed 前缀（`inheritedEventCount` 记录继承长度，可回放可审计）；**归属两套**——会话头元数据（持久）与 manager 激活（运行期 `rootOf()`），registry 直建只有前者；**预算在 provider**——每次委派都过 `maxDepth`，默认 1；**continuable 以持久化为前提**——委派不是临时对象，是可恢复的工作；**注册面 ≠ 能力面**——四个外部 driver 只登记不 spawn，能力探测把缺可执行文件/凭据/协议提前成 `D10_*_MISSING`，绝不静默回落进程内 provider；**声明式装配**——自写插件也走 patch 清单，Node 与 Bun 双运行时逐行一致。

上一篇：[D09 · dsh 的执行边界示例](../D09-dsh-sandbox-demo/README.md) ｜ 下一篇：[D11 · dsh 的长期运行示例](../D11-dsh-jobs-demo/README.md)
