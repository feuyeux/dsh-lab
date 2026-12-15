# D12 · dsh 的外部能力接入示例

本示例演示 dsh 外部能力接入的八种形态（S1–S4 是四种能力本体，S5–S8 是装配／观察／另一种协议入口，形态与要点见第 1 节表）。29 个插件在 `cordis.patch.yml` 里声明，第 30 个（ACP）只能在代码里注入（`config.stream` 是对象，见第 9 节）。

全程离线、不需要任何 key、不跑模型 turn：八个场景全部用真实服务 API 与真实工具管线驱动。版本面 `@deepseek-ai/*` 0.3.0-rc.2 + `@deepseek-ai/cordis` 4.2.0。

> **先跑起来**
>
> ```bash
> cd examples/D12-dsh-skills-mcp-demo
> pnpm install
> pnpm start          # 打印 S1–S8 八段：skill、工作区指令、MCP client、ACP 握手 + 跑 8 条断言
> ```
>
> **学完你能** —— 分清 dsh 里「给 agent 加能力」的八种形态，并为其中每一种找到装配落点。
> **前置** —— D01（boot 装配与清单层）。

![D12 · 外部能力接入的四形态本体：skill / 工作区指令 / MCP / web](diagrams/capability-shapes.svg)

交互版：[capability-shapes.html](diagrams/capability-shapes.html) · IR 源：[capability-shapes.architecture.json](diagrams/capability-shapes.architecture.json)

> 图只画 S1–S4 这四种**能力本体**；S5–S8 是「能力怎么被装配／被观察／被另一种协议接入」，没有第二张图，逐节文字 + 可运行证据在第 2～9 节。

## 0 知识点清单

本篇 十二 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | skill 的发现只读 frontmatter，正文要等被调用时才进上下文 | 第 2 节 · `src/index.ts:95` |
| K2 | 调用策略键是 kebab-case：`disable-model-invocation` 的 skill 对模型拒绝加载 | 第 2 节 · `src/index.ts:107` |
| K3 | 能力是数据：现场写一个目录即完成装配，发现是活的 | 第 2 节 · `src/index.ts:113` |
| K4 | 工作区指令超预算按链截断并报告 `truncated`，不报错 | 第 3 节 · `src/index.ts:153` |
| K5 | MCP 一个插件实例 = 一个 server，公开名带 `mcp__<server>__` 前缀 | 第 4 节 · `src/index.ts:168` |
| K6 | 可见集合 = 可直接执行的集合：`getAll(agent)` 返回此刻对 Agent 生效的根注册表条目 | 第 5 节 · `src/index.ts:178` |
| K7 | 缺凭据的 search 仍可见，但执行期以结构化错误明确失败 | 第 5 节 · `src/index.ts:206` |
| K8 | hook 的输入只活在子进程 stdin 上，靠 witness 落盘才看得见 | 第 6 节 · `src/index.ts:218` · `src/hooks-fixture.ts:53` |
| K9 | 多 hook 命中同一拦截点时按最严者胜合并（deny > ask > allow） | 第 6 节 · `src/index.ts:241` |
| K10 | `listConfigs` 读的是活的 Loader 树，不是静态清单文件 | 第 7 节 · `src/index.ts:281` |
| K11 | inventory 只给运行态，版本是「装了什么」，得另找已安装清单补上 | 第 8 节 · `src/index.ts:361` · `src/plugin-inventory.ts:44` |
| K12 | ACP 的 `config.stream` 是运行期传输覆盖，wire 是 NDJSON 的 JSON-RPC 2.0 | 第 9 节 · `src/index.ts:373` · `src/acp-transport.ts:44` |

## 1 机制：能力是数据，装配是配置

「给 agent 加能力」在 dsh 里有八种完全不同的形态：

| 形态 | 能力是什么 | 装配方式 | 本示例验证什么 |
|:-----|:-----------|:---------|:---------------|
| skill（S1） | 一个目录（SKILL.md） | 文件系统 provider 扫描 | 发现只读 frontmatter、正文按需加载、调用策略、活发现 |
| 工作区指令（S2） | 一个文件（AGENTS.md） | agent-instructions 按候选链加载 | 进基线上下文、按字节预算截断而不是报错 |
| MCP（S3） | 一个外部进程 | mcp-client 一行配置一个 server | stdio 实连、命名空间前缀、boot 返回前完成同步 |
| web（S4） | 一个 provider 注册 | web 缝 + fetch/search provider | **准入门控**（when + resolve）、本机可达、scheme/凭据边界 |
| hooks（S5） | 一份 Claude Code hooks.json | hooks-claude-code 桥 + shell 缝 | CC 的 stdin/exit/stdout 契约原样生效、真子进程、多 hook 命中同一拦截点时合并 |
| extensions（S6） | cordis 树本身 | host-runner + `/host` provider + tool-cordis | 「列插件 / 看某个插件的状态」变成两个只读工具调用 |
| plugin-inventory（S7） | Loader 的运行态投影 | 一行 host-plugin-inventory | 已装包 + 版本 + fiber 阶段，`pluginInventory.list()` 一次快照 |
| ACP（S8） | 另一条协议入口 | acp 插件 + `config.stream` | initialize 握手、能力声明、JSON-RPC 错误路径（离线、无端口） |

S5–S8 与 S1–S4 的区别不在「能力从哪来」，而在**它挂在哪一层**：S1–S4 加的是「工具/上下文」，S5 加的是「工具执行前的拦截」，S6/S7 加的是「对运行时自身的观察」，S8 加的是「第二个协议前端」——同一个 `ctx.agents`、同一个工具管线，八者挂上去的都只是数据、注册表与缝，不改工具管线本体。

**装配结构**：base 九行与 [dsh-agent-loop-demo](../D05-dsh-agent-loop-demo/README.md) 相同（执行器是 native，不跑 `run_code`）；能力栈二十行按形态分八组：

| 组 | 行 | 职责 |
|:---|:---|:-----|
| fs 与工作目录（2） | fs-local / working-directory | tool-skill / agent-instructions / hooks 的 inject 依赖 |
| Skill（3） | skill / skill-filesystem / tool-skill | 注册表 + 文件系统 provider + 模型面加载工具 |
| 工作区指令（1） | agent-instructions | AGENTS.md / CLAUDE.md 等候选按预算进上下文 |
| MCP（1） | mcp-echo | 一个 stdio 实例 = 一个命名空间 mcp__echo__* |
| 网络（4） | web / web-fetch-http / web-search-deepseek / tool-web | fetch 匿名可用，search 需要 DEEPSEEK_API_KEY |
| hooks（4，含 1 条禁用） | subprocess / bash（或 pwsh）/ hooks-claude-code | 进程缝 → shell 缝 → CC hook 桥 |
| extensions（3） | cordis-host-runner / cordis-inspect-providers / tool-cordis | 注册表 + 第一方 provider + 两个只读工具 |
| plugin-inventory / ACP 持久化（2） | plugin-inventory / session-persistence-jsonl | Loader 投影；ACP 的 sessionPersistence 依赖 |

ACP 是第 30 行，挂不进 YAML（`config.stream` 是对象不是标量），所以在 `src/index.ts` 里 `ctx.plugin()` 一次——全示例唯一一处程序化装配。

base 九行（与 D05 相同，此处只列 id 与包，行序即装配序）：

| id | 包 |
|---|---|
| `timer` | `@deepseek-ai/cordis-plugin-timer` |
| `system-prompt` | `@deepseek-ai/dsh-system-prompt` |
| `tools` | `@deepseek-ai/dsh-tools` |
| `tool-registry-native` | `@deepseek-ai/dsh-tool-registry-native` |
| `session` | `@deepseek-ai/dsh-session` |
| `session-projection` | `@deepseek-ai/dsh-session-projection` |
| `agent` | `@deepseek-ai/dsh-agent` |
| `llm` | `@deepseek-ai/dsh-llm` |
| `agent-loop` | `@deepseek-ai/dsh-agent-loop`（`config.agents: []`） |

> 依赖链新增部分：`hooks-claude-code` 注入 `shell + agents + workingDirectory`；`bash-local`（或 `pwsh-local`）注入 `subprocess` 并提供 `shell`；`cordis-host-runner` 注入 `tools` 并在构造器注册 `cordisInspect`；`cordis-inspect-providers` 注入 `cordisInspect + tools`；`tool-cordis` 注入 `tools + cordisInspect`；`host-plugin-inventory` 注入 `loader`；`acp` 注入 `agents + llm + sessionPersistence + sessions`。

## 2 场景①skill：目录即能力

**考点** —— K1、K2、K3

**装配**——三行：注册表、文件系统 provider、模型面加载工具（关默认根的原因见注释）。

```yaml
    # ── Skill：注册表 + 文件系统 provider + 模型面加载工具 ─────────────────
    - id: skill
      name: '@deepseek-ai/dsh-skill'

    # 隔离发现：关掉默认根（项目 .dsh/.agents、用户 home、bundled），
    # 只扫本工程自带的 skills/ 目录——输出不受本机 100+ skill 影响。
    - id: skill-filesystem
      name: '@deepseek-ai/dsh-skill-filesystem'
      config:
        includeDefaultRoots: false
        customSkillDirs: [!!js "process.cwd() + '/skills'"]

    - id: tool-skill
      name: '@deepseek-ai/dsh-tool-skill'
```

出处：`examples/D12-dsh-skills-mcp-demo/cordis.patch.yml:57-70`

**驱动**——发现只读 frontmatter，再用 `skill` 工具按需加载正文；最后现场写一个 skill 看发现是不是活的：

```ts
  // [K1] skill 的发现只读 frontmatter（name/description/调用策略），正文不读——
  // 正文要等 skill 工具被调用时才渲染进上下文，所以列表里看不到内容。
  const initial = await ctx.skills.list(lookup)
  const names = initial.map(skill => skill.name)
  console.log(`初始发现：${initial.length} 个（${names.join(', ')}）`)
  assert(names.includes('demo-greeter') && names.includes('demo-private'), '自带 skill 未被发现')

  // skill 工具按需加载正文：GREETER-BODY-42 只在这一步才进上下文。
  const loaded = await callTool(ctx, 'skill', { name: 'demo-greeter' }, agent)
  console.log(`skill 工具加载正文：isError=${loaded.isError}，${preview(loaded.content, 100)}`)
  assert(!loaded.isError && loaded.content.includes('GREETER-BODY-42'), 'skill 正文加载失败')

  // [K2] 调用策略键是 kebab-case：disable-model-invocation: true 的 skill 对模型
  // 拒绝加载（只能走用户手势），user-invocable 管另一边。
  const priv = await callTool(ctx, 'skill', { name: 'demo-private' }, agent)
  console.log(`私有 skill 模型加载：isError=${priv.isError}，${preview(priv.content, 100)}`)
  assert(priv.isError && priv.content.includes('not available for model invocation'), '私有 skill 应当拒绝模型加载')
```

出处：`examples/D12-dsh-skills-mcp-demo/src/index.ts:95-111`（锚点 [K1] 在 :95）

**实测**：

```text
=== S1 skill：目录即能力 ===
初始发现：2 个（demo-greeter, demo-private）
skill 工具加载正文：isError=false，<skill_content name="demo-greeter"> <skill_resources> Base directory for this skill: /Users/han/cod…
私有 skill 模型加载：isError=true，Error: skill "demo-private" is not available for model invocation
现场写入 runtime-note 后：3 个（demo-greeter, demo-private, runtime-note）
```

**机制**——`skill` 工具被调用时才把正文渲染成 `<skill_content name=...>` 块进上下文，`GREETER-BODY-42` 这个标记只在加载那一步出现；frontmatter 的 name + description 是必需字段，调用策略见 [K2]。现场写目录即完成装配、无需重启；chokidar watch 不一定立刻触发，示例用 40×100ms 轮询 `list` 直到数量达标。现场写的 `skills/runtime-note/` 会留到下次运行、污染初始计数，所以 boot 前 `rmSync` 清掉。

## 3 场景②工作区指令文件

**考点** —— K4

**装配**——一行，两处隔离都写在配置里：

```yaml
    # ── 工作区指令：AGENTS.md / CLAUDE.md 等候选按预算进上下文 ─────────────
    # projectRootMarkers 换成本工程自建的标记目录：默认 .git 会一路找到
    # 外层仓库根，把外层的 AGENTS.md 也读进来（输出就不确定了）。
    - id: agent-instructions
      name: '@deepseek-ai/dsh-agent-instructions'
      config:
        maxBytes: 65536
        projectRootMarkers: ['.dsh-project']
```

出处：`examples/D12-dsh-skills-mcp-demo/cordis.patch.yml:72-79`

**驱动**——直调包导出的 `loadBaselineInstructions`，与插件 pre-step 走同一条 discover → readBounded → render 路径：

```ts
  // 与插件 pre-step 同一条加载路径：discover → readBounded → render（预算截断）。
  const options = { cwd: process.cwd(), projectRootMarkers: ['.dsh-project'] }
  const baseline = await loadBaselineInstructions({ ...options, maxBytes: 65536 })
  if (baseline === undefined) throw new Error('断言失败：基线指令为空')
  const bytes = Buffer.byteLength(baseline.text, 'utf8')
  console.log(`AGENTS.md 进入基线：${baseline.text.includes('SKILLS-MCP-DEMO-7')}（渲染 ${bytes} 字节）`)
  assert(baseline.text.includes('SKILLS-MCP-DEMO-7'), '指令标记未出现在渲染文本里')

  // [K4] 预算是必填项：超了按候选链截断并报告 truncated，不报错——
  // 部分指令通常仍有用，报错等于把能用的也丢了。
  const tiny = await loadBaselineInstructions({ ...options, maxBytes: 64 })
  console.log(`预算 64 字节：truncated=${tiny?.truncated.length ?? 0} 个文件`)
```

出处：`examples/D12-dsh-skills-mcp-demo/src/index.ts:145-156`（锚点 [K4] 在 :153）

**实测**：

```text
=== S2 工作区指令文件 ===
AGENTS.md 进入基线：true（渲染 433 字节）
预算 64 字节：truncated=1 个文件
```

**机制**——0.3.0-rc.2 的 agent-instructions 是 **pre-step/inbox 驱动**，不再是 systemPrompt section。候选链含 AGENTS.md/CLAUDE.md 及 `.local` 变体；`maxBytes` 是必填预算，超了**按链截断并报告 `truncated`，不报错**——部分指令通常仍有用。候选链有两处必须隔离：项目根的漂移问题见装配注释（默认 `['.git']` 会找到外层仓库根）；用户全局指令读 `DSH_HOME`/`DSH_AGENTS_HOME`，两个 env 都指到工程内 `.dsh-home/`，否则 `~/.agents` 里的 AGENTS.md 会混进来。

## 4 场景③MCP：一个实例一个命名空间

**考点** —— K5

**装配**——一行配置一个 server（`command` 用 `process.execPath`，原因见注释）：

```yaml
    # ── MCP：一个 stdio 实例 = 一个命名空间 mcp__echo__* ───────────────────
    # server 是本工程自带的 mcp-echo-server.mjs（纯 JS，Node/Bun 都能跑）；
    # command 用 process.execPath，当前运行时是什么 server 就用什么。
    - id: mcp-echo
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: stdio
        serverName: echo
        command: !!js process.execPath
        args: [!!js "process.cwd() + '/mcp-echo-server.mjs'"]
        failOnStartupError: true
```

出处：`examples/D12-dsh-skills-mcp-demo/cordis.patch.yml:81-91`

**驱动**——`getAll()` 里直接可查，再调一次工具：

```ts
  // boot 返回前 mcp-client 已完成连接 + 初始工具同步：工具此刻已在注册表。
  const tools = ctx.tools.getAll().map(schema => schema.name)
  console.log(`mcp__echo__echo 已注册：${tools.includes('mcp__echo__echo')}`)
  assert(tools.includes('mcp__echo__echo'), 'MCP 工具未注册（server 连接失败？）')

  // [K5] MCP 一个插件实例 = 一个 server：公开名是 mcp__<serverName>__<rawName>，
  // wire 上只发 rawName（echo）——命名空间是客户端这一侧的隔离。
  const echoed = await callTool(ctx, 'mcp__echo__echo', { text: '你好，MCP' }, agent)
  console.log(`调用：isError=${echoed.isError}，${preview(echoed.content, 80)}`)
```

出处：`examples/D12-dsh-skills-mcp-demo/src/index.ts:163-171`（锚点 [K5] 在 :168）

**实测**：

```text
=== S3 MCP 命名空间 ===
mcp__echo__echo 已注册：true
调用：isError=false，echo: 你好，MCP
```

**机制**——命名空间由 `serverName` 一行决定（见 [K5]）：公开工具名是 `mcp__echo__echo`，wire 上只发 rawName `echo`。boot 返回前已完成连接 + 初始工具同步，所以开头 `getAll()` 直接可见。自带的 [mcp-echo-server.mjs](mcp-echo-server.mjs) 是 52 行纯 JS：newline-delimited JSON-RPC，只实现 initialize / ping / tools/list / tools/call 四个方法。stdio server 的 stdout 只能走协议——任何日志走 stdout 都会污染 JSON-RPC 流；initialize 回显客户端请求的 `protocolVersion` 最稳（SDK 校验版本协商）。MCP server 由 SDK 的 `StdioClientTransport` 自己 spawn，**不走** `dsh-subprocess-local`。

## 5 场景④web：可见集合 = 可直接执行的集合

**考点** —— K6、K7

**装配**——五行（不配 `searchProvider`/`fetchProvider`，各恰好一个可用 provider 时自动选中）：

```yaml
    # ── 网络：fetch 匿名可用，search 需要 DEEPSEEK_API_KEY ─────────────────
    # 不配 searchProvider/fetchProvider：各恰好一个可用 provider 时自动选中。
    - id: web
      name: '@deepseek-ai/dsh-web'

    # search/fetch provider 都通过 deepseekAuth 释放凭据；缺 key 时仍注册，执行期明确失败。
    - id: deepseek-auth
      name: '@deepseek-ai/dsh-deepseek-auth'

    - id: web-fetch-http
      name: '@deepseek-ai/dsh-web-fetch-http'

    - id: web-search-deepseek
      name: '@deepseek-ai/dsh-web-search-deepseek'
      config:
        apiKeyEnv: DEEPSEEK_API_KEY

    - id: tool-web
      name: '@deepseek-ai/dsh-tool-web'
```

出处：`examples/D12-dsh-skills-mcp-demo/cordis.patch.yml:93-111`

**驱动**——直接读 Agent 的可见集合，再真实抓一次本机服务：

```ts
  // [K6] 根注册表的当前条目就是可直接执行的集合：工具是否可调用由它此刻是否在
  // Agent 的可见集合里决定；没有再单独包一层「模型步准入」。
  const available = ctx.tools.getAll(agent).map(definition => definition.name)
  console.log(`Agent 可见 web_fetch：${available.includes('web_fetch')}；web_search：${available.includes('web_search')}`)
  assert(available.includes('web_fetch'), 'http fetch provider 匿名可用，应当可见')
```

出处：`examples/D12-dsh-skills-mcp-demo/src/index.ts:178-182`（锚点 [K6] 在 :178）

**实测**：

```text
=== S4 web 能力与执行边界 ===
Agent 可见 web_fetch：true；web_search：true
web_fetch 本机：isError=false，Fetched http://127.0.0.1:… (HTTP 200)
ftp scheme：isError=true，Error: unsupported URL scheme "ftp:"
URL 带凭据：isError=true，Error: credentials in URLs are not allowed
web_search 缺 key：isError=true，Error: no usable web provider is registered
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 17–24 行）

**机制**——`ctx.tools.getAll(agent)` 返回**此刻**对 Agent 生效的根注册表条目；旧版 `schemas()` 与带 `when` 的 `ResolvedToolSet` 已移除。`web_fetch`/`web_search` 注册时各自查 `ctx.web.fetchReady/searchReady()`，provider 可用就出现在可见集合里；不可用时仍注册，但执行期以结构化错误 fail-loud。缺 `DEEPSEEK_API_KEY` 时 search provider 报 `no usable web provider is registered`——比静默跳过更早暴露配置问题。`deepseekAuth` 是 search/fetch 释放凭据的公共依赖；缺它时两个 provider 都会停在 PENDING。

fetch 的边界与网络无关：只容 http/https（`unsupported URL scheme`）、URL 不许带凭据（`credentials in URLs`）。http provider **明确可达本机/内网**——这正是离线也能演示真实 fetch 的原因。

## 6 场景⑤hooks：CC 的 hooks.json 原样跑在拦截缝上

**考点** —— K8、K9

**装配**——四行：进程缝 → shell 缝 → CC hook 桥（命令经 `ctx.shell`；执行器平台二选一，原因见注释）：

```yaml
    # ── hooks 组：Claude Code hooks.json 原样跑在 dsh 的拦截缝上 ────────────
    # hooks 的命令经 ctx.shell 执行：subprocess-local 提供进程缝，bash-local 把它
    # 包成 shell 执行器（Bun 会吞掉 runner 的 `--` 分隔符，补丁层见 runtime/）。
    - id: subprocess
      name: '@deepseek-ai/dsh-subprocess-local'

    - id: bash
      name: '@deepseek-ai/dsh-bash-local'
      disabled: !!js "process.platform === 'win32'"
      config:
        timeoutMs: 30000

    # Windows 没有 bash：换 pwsh-local 提供同一个 ctx.shell 服务（二选一，不能同时挂）。
    - id: pwsh
      name: '@deepseek-ai/dsh-pwsh-local'
      disabled: !!js "process.platform !== 'win32'"
      config:
        timeoutMs: 30000

    # configPath 在 boot 前由 src/index.ts 写入：command 里要带当前运行时的
    # process.execPath（Node 与 Bun 各跑各的），静态 JSON 写不死。
    # projectDir 显式给：CC 的 hook 常用 $CLAUDE_PROJECT_DIR 定位工程文件。
    - id: hooks-claude-code
      name: '@deepseek-ai/dsh-hooks-claude-code'
      config:
        configPath: !!js "process.cwd() + '/hooks/hooks.json'"
        projectDir: !!js process.cwd()
        defaultTimeoutMs: 20000
```

出处：`examples/D12-dsh-skills-mcp-demo/cordis.patch.yml:113-140`

`hooks/hooks.json` 在 `boot()` **之前**由 `src/hooks-fixture.ts` 生成（命令必须带当前运行时的 `process.execPath`，原因见装配注释）。生成出来的形状（路径已归一）：

```json
…（略：命令里的 execPath / root 已归一；真文件由 src/hooks-fixture.ts 在 boot 前生成）
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "mcp__echo__echo",
        "hooks": [
          {
            "type": "command",
            "command": "\"<execPath>\" \"<root>/hooks/pre-tool-policy.mjs\" allow",
            "timeout": 20
          }
        ]
      },
      {
        "matcher": "mcp__echo__echo",
        "hooks": [
          {
            "type": "command",
            "command": "\"<execPath>\" \"<root>/hooks/pre-tool-policy.mjs\" guard",
            "timeout": 20
          }
        ]
      }
    ]
  }
}
```

出处：`examples/D12-dsh-skills-mcp-demo/src/hooks-fixture.ts:62-67`（锚点 [K8] 在 :53）

**驱动**——工具管线直接驱动（不跑模型），hook 的输入见证按调用前后取差集：

```ts
  // [K8] hook 的**输入**是运行时不可见的（只活在子进程 stdin 上），所以 hook 脚本自己
  // 往 hooks/hook-witness.jsonl 落一份；这里按调用前后取差集。
  const witnessBefore = readHookWitness(HOOKS.witnessPath).length
  // 落库记录（hook/invoked / hook/result）走 session/event 订阅：同步读历史接口已废弃。
  const durable: { type: string; data: Record<string, unknown> }[] = []
  const off = ctx.on('session/event', (session, event) => {
    if (String(session.header.id) !== String(agent.session.header.id)) return
    if (event.type !== 'hook/invoked' && event.type !== 'hook/result') return
    durable.push({ type: event.type, data: JSON.parse(JSON.stringify(event.data)) as Record<string, unknown> })
  })

  const allowed = await callTool(ctx, 'mcp__echo__echo', { text: '你好，hooks' }, agent)
  const blocked = await callTool(ctx, 'mcp__echo__echo', { text: 'HOOK-DENY-ME' }, agent)
  off()

  const witness = readHookWitness(HOOKS.witnessPath).slice(witnessBefore)
  console.log(`两次调用共触发 ${witness.length} 个 hook 进程（matcher=mcp__echo__echo × 2 组 × 2 次）`)
  assert(witness.length === 4, `应当触发 4 个 hook 进程，实际 ${witness.length}`)

  // 放行那次：guard 组不表态（exit 0 无输出），allow 组说 allow → 合并 allow，工具照跑。
  console.log(`放行调用：isError=${allowed.isError}，${preview(allowed.content, 60)}`)
  assert(!allowed.isError && allowed.content.includes('echo: 你好，hooks'), '非拦截调用应当正常返回')

  // [K9] 拦截那次：allow 组仍说 allow，guard 组说 deny → 多 hook 命中同一拦截点时
  // 按最严者胜合并（deny > ask > allow），工具被挡。
  console.log(`拦截调用：isError=${blocked.isError}，${preview(blocked.content, 90)}`)
  assert(blocked.isError && blocked.content.includes('BLOCKED-BY-GUARD-HOOK'), 'guard 组应当拦下含 HOOK-DENY-ME 的调用')
```

出处：`examples/D12-dsh-skills-mcp-demo/src/index.ts:218-244`（锚点 [K8] 在 :218）

**实测**：

```text
=== S5 hooks 组：Claude Code hook 跑在拦截缝上 ===
两次调用共触发 4 个 hook 进程（matcher=mcp__echo__echo × 2 组 × 2 次）
   …（略）
hook 输出（落库）：invoked=4 条，result=4 条，decision=[allow, pass, allow, deny]
合并规则：allow + deny → deny（最严者胜）；deny 记录 exitCode=0，durationMs=77.08104199999991
```

**机制**——桥把 CC 的七个事件逐个映射到 dsh 的缝：`PreToolUse → tools/pre-execute`、`PostToolUse → tools/post-execute`、`UserPromptSubmit → agent/pre-step`、`Stop → agent/turn-stopping`、`SessionStart → agent/created`、`SubagentStart/Stop → subagent/start|end`。命令本身经 `ctx.shell` 起**真子进程**，stdin 是 CC 的 payload（`session_id`/`hook_event_name`/`tool_name`/`tool_input`/`cwd`），决定走三条通道：exit 2 = block（stderr 是理由）、exit 0 + stdout JSON 的 `hookSpecificOutput.permissionDecision`（allow/deny/ask 只认这一路；顶层 `decision` 只认 approve/block）、`additionalContext`/`systemMessage` 累积。命中多个 hook 时由 `mergeHookOutputs` 归并成**最严**结论：deny > ask > allow。每次运行还在会话日志里落一对 `hook/invoked` + `hook/result`（log-only，turn 内配对）。

[hooks/pre-tool-policy.mjs](hooks/pre-tool-policy.mjs) 是一个**未做改动**的 CC command hook：不 import 任何 `@deepseek-ai/*`，只做「读 stdin 的 JSON → 看载荷 → 写 stdout 的 JSON」；`guard` 模式命中 `HOOK-DENY-ME` 就 deny，`allow` 模式恒放行。它额外把每次的 stdin 追加到 `hooks/hook-witness.jsonl`——hook 的输入只活在子进程 stdin 上，不落一份就打印不出来。

**没做的**：`updatedInput`（改写工具入参）与 `systemMessage` 上游只记 warn 不生效；`Stop` 强制续跑与 `UserPromptSubmit` 注入见第 13 节。

## 7 场景⑥extensions：cordis 树本身成为对象

**考点** —— K10

**装配**——两行（注册表 + 只读工具，第一方 provider 由 host-runner 自己注册）：

```yaml
    # ── extensions 组：cordis 树本身成为可查询对象 ─────────────────────────
    # host-runner 的构造器里注册 cordisInspect 注册表并挂上四个第一方 provider
    # （Service / Event / Config / Tool）；tool-cordis 把注册表暴露成一个只读工具。
    - id: cordis-host-runner
      name: '@deepseek-ai/dsh-cordis-host-runner'

    - id: tool-cordis
      name: '@deepseek-ai/dsh-tool-cordis'
```

出处：`examples/D12-dsh-skills-mcp-demo/cordis.patch.yml:142-149`

工具签名（rc.15 起两个工具合并成一个，`query` 可省略）：

```text
cordis_inspect()                                        → { providers: [{platform, id, methods}] }
cordis_inspect({ query: {platform, provider, method, input} }) → { platform, provider, method, data }
```

**驱动**——「列插件」用 `Config.listConfigs` 拿一页目录；「看某个插件的状态」用同一个方法 + `entry` 拿单条详情：

```ts
  // [K10] 列插件：Config.listConfigs 读的是**活的 Loader 树**（不是静态清单文件），
  // 每条给 Loader id、patch id、插件名与 Config 状态（schema / absent / unsupported / tree / inactive）。
  const directory = await callTool(ctx, 'cordis_inspect', {
    query: {
      platform: 'host',
      provider: 'Config',
      method: 'listConfigs',
      input: { limit: 100 },
    },
  }, agent)
  assert(!directory.isError, `listConfigs 失败：${preview(directory.content, 120)}`)
```

出处：`examples/D12-dsh-skills-mcp-demo/src/index.ts:281-291`（锚点 [K10] 在 :281）

**实测**：

```text
=== S6 extensions 组：cordis 树成为可查询对象 ===
inspect provider：host/Service(1)，host/Event(1)，host/Config(1)，host/Tool(1)
列插件：total=30 条，nextOffset=null，Config 状态分布=absent:10 schema:18 tree:1 inactive:1
```

**机制**——host-runner 在构造时把自己实现的四个第一方 provider 注册进 `cordisInspect`；`tool-cordis` 只负责把注册表暴露成一个只读工具。Config provider 读的是**活的 loader 树**（`[...loader.entries()]`），每行给 Loader id、patch id、插件名和 Config 状态（`schema`/`absent`/`unsupported`/`tree`/`inactive`）；带 `entry` 时还把该插件的原生 Schemastery Config 投影成 JSON Schema 2020-12。所以「列插件」和「看某个插件的状态」不是读一份清单文件，而是读**正在跑的这棵树**。

- **provider 目录**：`host/*` 四个；`client/*` 为空是因为本示例没有浏览器端；
- **30 条**里 1 条是 `cordis:include` 载体（`tree`），18 条声明了原生 Config（`schema`），10 条没有 Config（`absent`），1 条被禁用（`inactive`）；
- **单条目**：Loader id 是 `include:hooks-claude-code`，`status=schema`，Config 投影是 `anyOf[对象, loaderExpression]` 的形状，`configPath` 必填所以 `acceptsMissing=false`；
- **packageDir 为空**是设计使然：这个字段要 `pluginPackages` 服务（profile 解析层），本示例是裸 `boot()`。

## 8 场景⑦plugin-inventory：已装包 + 运行态

**考点** —— K11

**装配**——一行；`session-persistence-jsonl` 是 ACP 的 `sessionPersistence` 依赖（见场景⑧）：

```yaml
    # ── plugin-inventory：Loader 的只读投影（pluginInventory service） ──────
    - id: plugin-inventory
      name: '@deepseek-ai/dsh-host-plugin-inventory'

    # ── ACP：sessionPersistence 是 acp 的 inject 依赖（initialize 也要它） ──
    # 会话落盘根在本工程 .dsh-home/sessions；initialize/能力探测本身不写会话。
    - id: session-persistence-jsonl
      name: '@deepseek-ai/dsh-session-persistence-jsonl'
      config:
        root: !!js "dshHomePath('sessions')"
```

出处：`examples/D12-dsh-skills-mcp-demo/cordis.patch.yml:151-160`

**驱动**——服务刻意不 merge 进 `Context` 类型，所以按名字取；`toInventoryRows` 把快照投影成 `name@version phase`：

```ts
  // 服务只做 Loader 投影（Remote-only，不 merge 进 Context 类型），这里按名字取。
  const gateway = ctx.get('pluginInventory') as unknown as { list(): Promise<PluginInventorySnapshot> } | undefined
  assert(gateway !== undefined, 'pluginInventory 服务未注册（patch 里没有挂 host-plugin-inventory？）')
  const snapshot = await gateway!.list()
  const rows = toInventoryRows(snapshot)
  // Loader 自己也有行：`cordis:include` 是把 patch 子树接进根清单的载体，不是已安装的包。
  const carriers = rows.filter(row => row.moduleName.startsWith('cordis:'))
  const plugins = rows.filter(row => !row.moduleName.startsWith('cordis:'))
  const phases = [...countByPhase(rows)].map(([phase, count]) => `${phase}:${count}`).join(' ')
  console.log(`Loader 行：${rows.length} 条 = 插件行 ${plugins.length} + Loader 载体行 ${carriers.length}（${carriers.map(row => row.moduleName).join(', ')}）`)
  console.log(`阶段分布：${phases}`)
  for (const row of plugins.slice(0, 5)) console.log(`  ${formatInventoryRow(row)}`)
  console.log(`  …（另 ${Math.max(0, plugins.length - 5)} 条同形，末条：${formatInventoryRow(plugins.at(-1) as (typeof plugins)[number])}）`)
  const unresolved = plugins.filter(row => row.version === '?')
  const resting = plugins.filter(row => row.phase !== 'active')
  console.log(`版本解析：${plugins.length - unresolved.length}/${plugins.length} 条命中已安装 package.json`)
  console.log(`非 active 的插件行：${resting.map(formatInventoryRow).join('; ') || '无'}`)
  assert(rows.length >= 25, `Loader 行应当 ≥ 25，实际 ${rows.length}`)
  assert(plugins.length >= 25, `插件行应当 ≥ 25，实际 ${plugins.length}`)
  assert(unresolved.length === 0, `插件行都应当解析出版本，未解析：${unresolved.map(row => row.moduleName).join(', ')}`)
  // 唯一没在跑的那一行是「平台二选一」被禁用的：非 Windows 上 pwsh 不启用。
  assert(resting.length === 1 && resting[0]?.enabled === false, '唯一非 active 的行应当是被禁用的平台分支')
  // [K11] 版本口径与 package.json 的精确 pin 一致——「pin」在这里是可断言的，不是口号：
  // inventory 只给运行态，版本是「装了什么」，由 src/plugin-inventory.ts 另找已安装清单补上。
  const hooksRow = rows.find(row => row.moduleName === '@deepseek-ai/dsh-hooks-claude-code')
  const pinned = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }).dependencies['@deepseek-ai/dsh-hooks-claude-code']
  assert(hooksRow?.version === pinned, `hooks-claude-code 版本应当与 package.json 的 pin 一致（${String(pinned)}），实际 ${String(hooksRow?.version)}`)
```

出处：`examples/D12-dsh-skills-mcp-demo/src/index.ts:339-367`（锚点 [K11] 在 :361）

**实测**：

```text
=== S7 plugin-inventory：已装包与其版本 ===
Loader 行：31 条 = 插件行 30 + Loader 载体行 1（cordis:include）
   …（略）
版本解析：30/30 条命中已安装 package.json
非 active 的插件行：@deepseek-ai/dsh-bash-local@0.3.0-rc.2 null (disabled)
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 40–50 行）

**机制**——`pluginInventory` 是 Remote-only 服务，`list()` 每次调用都重读 `ctx.loader.entries()`：非 group 的每一行给 entryId、模块名、是否启用、根 fiber 阶段（pending/loading/active/failed/unloading/null），有 `pluginPackages` 时再带显示元数据。它**不含版本**——版本是「装了什么」，不是「跑着什么」，所以 [src/plugin-inventory.ts](src/plugin-inventory.ts) 按模块名解析已安装 package.json 补上版本（先试 `<name>/package.json`，失败则从入口向上找最近的清单），两半合成一行 `name@version phase`。

断言钉在 `src/index.ts` 的 S7 块里（行数、版本解析、唯一非 active 行各一条）；快照是时间点投影：S7 跑在 S8 之前，所以它数到的 30 行里还没有 ACP。

## 9 场景⑧ACP：另一条协议入口

**考点** —— K12

**装配**——第 30 行只能在代码里。`dsh-acp` 的默认传输是 `ndJsonStream(process.stdout, stdin)`：进程 stdout 归协议所有，日志一行都不能进；示例要同时打印自己的输出，所以用 `Config.stream`（上游明确留出的"运行期传输覆盖"，测试也走这条路）：

**驱动**——建一条内存管道当传输，把 ACP 插件挂上去后按协议握手：

```ts
  // [K12] ACP 的 config.stream 是「消息级」双向流（上游留出的运行期传输覆盖）；
  // 生产用 ndJsonStream(stdio)，示例换成内存管道——没有子进程、没有 socket，
  // 握手也照样是真实协议。
  const link = createAcpLink()
  const acpPlugin = {
    name: 'acp-in-memory',
    inject: [...AcpPlugin.inject],
    apply(inner: Context) {
      AcpPlugin.apply(inner, {
        provider: 'demo-route',
        model: 'demo-model',
        stream: link.stream,
      } as unknown as Parameters<typeof AcpPlugin.apply>[1])
    },
  }
  const acpFiber = await ctx.plugin(acpPlugin)
```

出处：`examples/D12-dsh-skills-mcp-demo/src/index.ts:373-388`（锚点 [K12] 在 :373）

[src/acp-transport.ts](src/acp-transport.ts) 造这条链路：服务端拿**消息级** `{readable, writable}`（ACP 的 `Stream` 契约），客户端是**字节级** NDJSON——中间是 `LineDecoder` 的切行与 `AcpClient` 的按 id 配对。两端都真实：服务端是 `dsh-acp` 本体，客户端发的是真正的 `{"jsonrpc":"2.0","id":1,"method":"initialize",…}\n`。

**实测**：

```text
=== S8 ACP：initialize 能力协商 + 错误路径 ===
握手：protocolVersion=1（客户端报 1），对端=deepseek-harness-acp@0.0.1
   …（略）
错误路径（未知方法）：code=-32601 message=-32601: "Method not found": session/does-not-exist
ACP 链路已关闭（内存管道 EOF），没有起任何监听端口
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 52–58 行）

**机制**——`dsh-acp` 是 automation-only 的 ACP server：JSON-RPC 2.0 over stdio，暴露 `initialize` / `session/new` / `session/prompt` / `session/cancel` 等。本示例做到的是**握手 + 能力探测 + 两条错误路径**：`initialize` 打印对端声明的 `agentCapabilities`（`mcp={"http":true}`、`session=close,list,resume`、`authMethods=[]`）；`session/new` 传相对 `cwd` 得到 `-32602` 且理由写明；未知方法得到 `-32601`。`session/new` 真正建会话、`session/prompt` 与权限请求、MCP 挂载都属"真跑一轮"的场景，见第 13 节。

`prompt.image=false` 不是抄常量：`initialize` 里 `supportsAcpImagePrompts(ctx, …)` 真的去查了 `attachments` 服务与 `llm.resolveModelInfo(provider, model)`——本示例两者都没组合，所以探测结果是"不支持图片"。**能力是探出来的，不是写死的**。

## 10 运行

```bash
cd examples/D12-dsh-skills-mcp-demo

# 安装依赖（39 个运行时依赖；subprocess-local 的 postinstall 会准备 runner，
# koffi / node-pty 按 allowBuilds 放行）
pnpm install

pnpm start               # Node：八场景全离线，末行 SKILLS_MCP_OK
pnpm run start:bun       # Bun：经 runtime/run-bun.mjs 注入 --preload（见下）
pnpm run typecheck       # tsc --noEmit

pnpm test                # 机制级测试：Node 8 条
pnpm run test:bun        # 同上，Bun 侧
```

`pnpm start` 的完整输出 = 首行 `runtime = …` + 第 2～9 节的八段实测按序拼接 + 末行 `SKILLS_MCP_OK`。Node 与 Bun 逐行同形，只差 `runtime` 行与每次运行必变的值（随机端口、`session_id`、截断的本机路径等），两侧留档见 [runtime-out-node.txt](runtime-out-node.txt) / [runtime-out-bun.txt](runtime-out-bun.txt)。

**Bun 补丁层 `runtime/`。** hook 命令经 `ctx.shell → subprocess-local` 执行，它用一个**私有 runner 子进程**跑命令 `process.execPath <runner.js> -- <target argv…>`。Bun 会吞掉脚本路径之后的第一个 `--`，runner 的 `parseRunnerTargetArgv` 于是报 `subprocess runner requires target argv after a private -- delimiter`。修法只能是 **preload**：`process.argv` 在任何主模块代码之前已定形，把 `--` 补回索引 2 即可；而 runner 是孙进程，命令行 `--preload` 到不了那一层，只有 `BUN_OPTIONS` 会继承——所以 `start:bun` 走 `node runtime/run-bun.mjs` 这层薄壳。

[runtime/bun-preload.mjs](runtime/bun-preload.mjs) 的核心就一个函数（"只在 runner 入口、且只在缺 `--` 时补"）：

```js
function restoreRunnerDelimiter() {
  if (process.env.DSH_SUBPROCESS_RUNNER === undefined) return

  const entry = process.argv[1]
  if (entry === undefined) return
  // runner 入口可能是 runner.js（构建产物）或 bin.ts（源码形态）。
  const name = entry.split(/[\\/]/).pop()
  if (name !== 'runner.js' && name !== 'bin.ts') return
  if (process.argv[2] === '--') return

  process.argv.splice(2, 0, '--')
}

restoreRunnerDelimiter()
```

出处：`examples/D12-dsh-skills-mcp-demo/runtime/bun-preload.mjs:33-46`


（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）
## 11 文件与验证

```text
D12-dsh-skills-mcp-demo/
├── cordis.yml              # []，装配全在 patch
├── cordis.patch.yml        # 插件树（第 1 节装配表、第 2～8 节按场景摘录）
├── package.json            # 39 个运行时依赖 + 3 个 devDependencies
├── pnpm-workspace.yaml     # pnpm 11 设置：allowBuilds / minimumReleaseAge
├── tsconfig.json           # 与 D05 逐字一致（strict + nodenext + noEmit）
├── mcp-echo-server.mjs     # 自带 MCP stdio server（52 行）
├── hooks/pre-tool-policy.mjs # CC 原样的 command hook（61 行）
├── runtime/                # run-bun.mjs（注入 BUN_OPTIONS，55 行）+ bun-preload.mjs（46 行）
├── skills/                 # demo-greeter / demo-private 两个示例 skill
├── src/
│   ├── index.ts            # 八场景 + 断言（450 行）
│   ├── tools.ts            # callTool 封装（32 行）
│   ├── acp-transport.ts    # NDJSON 切行 + ACP 客户端 + 内存管道（297 行）
│   ├── hooks-fixture.ts    # 生成 hooks.json / 读 witness（99 行）
│   ├── plugin-inventory.ts # 快照 → name@version phase（107 行）
│   └── tests/d12-extensions.test.ts  # 8 条机制级测试（211 行）
├── runtime-out-node.txt / runtime-out-bun.txt   # 两侧历史留档
└── diagrams/               # capability-shapes：SVG / 交互 HTML / IR
```

运行期产物（已 gitignore，每次运行自动生成/清理）：`.dsh-home/`（含 `sessions/`）、`.dsh-project/`、`AGENTS.md`、`skills/runtime-note/`、`hooks/hooks.json`、`hooks/hook-witness.jsonl`。

**机制级测试（8 条，Node 与 Bun 各跑一遍）**：

| 测试名 | 钉住什么 |
|:--|:--|
| `hooks：writeHooksFixture 生成两个 PreToolUse matcher 组，命令带当前运行时` | hooks.json 的形状与"命令带 execPath"这条硬约束 |
| `hooks：guard 模式按 stdin 载荷 deny，放行时不表态` | CC 的 exit 0 + stdout JSON 契约；真子进程；witness |
| `hooks：readHookWitness 忽略半行与坏 JSON` | 见证文件解析的容错（半行不是证据） |
| `hook-protocol：allow + deny 合并为 deny（deny > ask > allow）` | 合并规则本身（直接测上游库） |
| `acp：LineDecoder 跨 chunk 还原被切断的 NDJSON 行` | 多字节字符被切开时仍能拼回 |
| `acp：AcpClient 按 id 对响应，error 归一成 JsonRpcError` | JSON-RPC 的 id 配对与错误码 |
| `plugin-inventory：installedVersion 解析直接依赖与子路径插件` | `<name>/package.json` 与"入口向上找清单"两条路 |
| `plugin-inventory：toInventoryRows/countByPhase 保留 Loader 顺序与阶段计数` | 投影不改顺序、阶段计数正确 |

**按顺序验证**（命令见第 10 节）：`pnpm install` → `pnpm run typecheck` 0 错误 → `pnpm start` 末行 `SKILLS_MCP_OK`（八段与第 2～9 节实测一致）→ `pnpm run start:bun` 除 `runtime` 行与随机值外同形 → `pnpm test` / `pnpm run test:bun` 各 8 条全绿；再跑一遍 `pnpm start`，boot 前清理保证初始发现仍是 2 个。

本示例不依赖任何环境变量、端口或外部服务：`DSH_HOME`/`DSH_AGENTS_HOME` 由代码自己指向工程内 `.dsh-home`，`DEEPSEEK_API_KEY` 在 boot 前被刻意删除以保证缺 key 失败确定；S4 的 HTTP 靶子是本机现起现关的，ACP 连端口都不占。前置条件 Node ≥ 22.18 / Bun ≥ 1.4.4（`tsconfig.json` 与 D05 逐字一致，14 行）。

## 12 延伸阅读

配套源码：[extensions 组](../../sources/deepseek-harness/packages/extensions)（能力包的四种发放形态，§4.2 skill 组、§4.12 mcp-client）、[07 请求管线](../../sources/deepseek-harness/packages/llm/llm/src/index.ts)（§7.14 ToolsService 注册表）。

## 13 本篇不覆盖

本示例故意不演示下列内容，它们各有更合适的落点：

| 不覆盖 | 为什么 | 去哪看 |
|:--|:--|:--|
| 真实模型 turn（prompt / tool-call 循环 / 流式回复） | 跑 turn 要 key，本篇只演示能力怎么接进来 | [D05-dsh-agent-loop-demo](../D05-dsh-agent-loop-demo/README.md) |
| ACP 的 `session/new` / `session/prompt` / 权限请求 / MCP 挂载 | `initialize` 之后每一条都要真模型与审批流 | `sources/deepseek-harness/packages/acp/acp/tests/{bridge,turns}.spec.ts`；subagent 的 ACP driver 见 [D10-dsh-subagent-demo](../D10-dsh-subagent-demo/README.md) |
| hooks 的 `Stop` 强制续跑、`UserPromptSubmit` 上下文注入、`SubagentStart/Stop` | 前两个要真实 turn 边界，后一个要子代理 | `packages/experimental/hooks-claude-code/src/index.ts`；`Stop` 的行为见 [D05-dsh-agent-loop-demo](../D05-dsh-agent-loop-demo/README.md) 的 turn-stopping 场景 |
| hooks 桥的 Codex 方言（`@deepseek-ai/dsh-hooks-codex`） | 与 CC 桥共用 `hook-protocol`，差异只在 payload/环境/匹配模式 | `packages/experimental/hooks-codex/src/index.ts` |
| `cordis_define` / `cordis_run`（动态插件生命周期） | extensions 组的**写**半边：要 VM 沙箱 + 人工批准 + client 半边 | `packages/extensions/cordis-host-runner/src/index.ts` 的 `DynamicCordisRunnerService` |
| `client/*` inspect provider（浏览器端槽位/主题/API 目录） | 要一个连上的 Harness 页面（`typertGateway.hasLiveClient()`） | [D18-dsh-web-host-demo](../D18-dsh-web-host-demo/README.md) |
| plugin-inventory 的 `agentPresets` 与 `meta` 显示元数据 | 要组合 agent-preset roster / `pluginPackages`；本示例是裸 `boot()` | [D15-dsh-chat-demo](../D15-dsh-chat-demo/README.md)（profile 组合）与 [D19-dsh-settings-demo](../D19-dsh-settings-demo/README.md) |
| `pluginManager` 的启停/安装（inventory 的"管理"半边） | inventory 是只读快照；写操作走插件管理器与 profile | `packages/boot/plugin-manager`；[D18-dsh-web-host-demo](../D18-dsh-web-host-demo/README.md) |
| 沙箱/审批对 hook 命令的约束 | 本示例的 hook 命令是本地可信脚本，不经过 sandbox-policy | [D09-dsh-sandbox-demo](../D09-dsh-sandbox-demo/README.md)（`bash-sandbox` + 审批） |
| web_search 的真实检索 | 需要 `DEEPSEEK_API_KEY`；本示例只演"缺 key 在准入阶段被挡" | [D15-dsh-chat-demo](../D15-dsh-chat-demo/README.md)（有 key 路径） |

## 14 小结

1. **能力是数据，装配是配置**——五种能力本体都不改工具管线本体，现场写目录即完成装配。
2. **schemas 可见 ≠ 此刻可调用**——when + resolve 的准入门控把「工具何时可用」做成显式判决，缺凭据的 search 在准入阶段就被挡下。
3. **拦截缝是"决定"而不是"通知"**——CC 的 hooks.json 原样就能让一个工具调用停下来：退出码/stdout JSON 被解码成决定，多 hook 命中时 `deny > ask > allow`，每次运行还落一对 `hook/invoked`+`hook/result`。
4. **运行时自身也是对象**——cordis 树的每个条目都能被 `cordis_inspect_query` 查到（含投影后的 Config schema），`pluginInventory` 把运行态与已装版本拼成一张快照；这比读清单文件更接近"正在跑什么"。
5. **同一套 agent 能有第二个协议前端**——ACP 的 `initialize` 在内存管道里跑通，能力声明与两条错误码都可读，`prompt.image=false` 是真探测出来的。
6. **隔离是离线确定性的前提**——skill 根、项目标记、home env、key 清理、运行残留清理、hook 见证清理；Bun 侧多一个补丁点（runner 的 `--`），收在 `runtime/` 一处。

兄弟示例：[dsh-tool-pipeline-demo](../D02-dsh-tool-pipeline-demo/README.md)（工具管线本体）、[dsh-jobs-demo](../D11-dsh-jobs-demo/README.md)（需要五条 Bun 缝的对照组）、[dsh-context-demo](../D03-dsh-context-demo/README.md)（上下文装配）、[dsh-web-host-demo](../D18-dsh-web-host-demo/README.md)（宿主/网关面，含 client 侧 inspect 与 Remote）。
上一篇：[D11 · dsh 的长期运行示例](../D11-dsh-jobs-demo/README.md) ｜ 下一篇：[D13 · dsh 的存储示例](../D13-dsh-storage-demo/README.md)
