# D01 · dsh 的 boot() 装配示例

本示例演示 `boot()` 声明式装配的五件事：prepare + patch 层建起最小树、overlay 整配置替换、required 行失败的 fail-loud、缺服务行的 PENDING 与运行时激活、dispose 逆序回收。hello 与 broken 两个本地插件都在 YAML 清单里声明，代码里没有一处 `ctx.plugin()`。

dsh 的 CLI、Web 服务、headless runner 共用同一套启动胶水 `@deepseek-ai/dsh-app-boot`。全部场景离线、不碰模型、不需要 key；版本面 0.3.0-rc.2（npm `next` 通道；源码快照同版：`sources/deepseek-harness` @ `9c2670d`）、`@deepseek-ai/cordis` 4.2.0，Node 与 Bun 输出逐行一致（首行 runtime 标识除外）。

> **先跑起来**
>
> ```bash
> cd examples/D01-dsh-boot-demo
> pnpm install
> pnpm start          # 打印 S1–S5 五段：最小树 settle、overlay、fail-loud、PENDING→ACTIVE、dispose 回收
> ```
>
> **学完你能** —— 用 boot() 声明式装配一棵最小服务树，并说清 patch 层叠加与 fail-loud 的边界。
> **前置** —— C01（seam 与 inject）——本篇是 dsh 系第一篇；全程离线，不需要 key。

![D01 · boot() 声明式装配：清单层 → 最小树 → 服务驱动激活](diagrams/boot-assembly.svg)

交互版：[boot-assembly.html](diagrams/boot-assembly.html) · IR 源：[boot-assembly.architecture.json](diagrams/boot-assembly.architecture.json)

## 1 机制：装配从命令变成清单

`boot()` 回答四个问题：**装配从哪来**（一份 `cordis.yml` 加若干 patch 层，不是代码里的 `ctx.plugin()` 长链）、**宿主逻辑插在哪**（`prepare` 在 Loader 装好之后、配置条目挂载之前）、**坏了怎么办**（required 行没激活就抛 `StartupError`）、**没坏但没齐怎么办**（缺服务的行只 warn，不拦）。

> 激活的驱动力是服务可用性，不是启动顺序。PENDING 不是错误，是等待。
>
> 「`ctx.use` 替换了 `ctx.plugin`」——**只对上游 cordis 成立**；「还在用 `ctx.plugin`」——**在 dsh fork 里不是“还在用”，而是唯一正确写法**

签名（`index.ts:1220-1226`，0.3.0-rc.2 快照）——五个形参的职责见第 2 节的表：

```ts
export async function boot(
  binName: string,
  absoluteConfigPath: string,
  patches?: PatchOptions[],
  prepare?: (ctx: Context) => Promise<void> | void,
  bareModuleBaseUrl?: string,
): Promise<Context> {
```

内部时序（`index.ts:1220-1286`）：

```text
new Context()
  → ctx.baseUrl = 配置目录
  → ctx.provide('dshHomePath', dshHomePath)     // !!js 表达式可用的 home 解析器
  → ctx.plugin(Loader)                          // Loader 先就位
  → prepare?.(ctx)                              // ← 宿主服务在这里进树
  → mountRootInclude(...)                       // 挂 cordis:include，加载根配置 + patches
  → ctx.get('loader')?.await()                  // 等整棵树 settle
  → auditStartupEntries(ctx, binName)           // 启动审计
  → return ctx
```

两个失败标签值得记住：`prepare` 抛错标 **`host preparation failed`**（此时还没有任何配置条目挂载）；之后抛错标 **`plugin tree failed to load`**。失败路径先 `ctx.fiber.dispose()` 再抛——不会留下半棵树。

启动审计的规则（`auditStartupEntries`，`index.ts:1173`）：全局 required 清单（`index.ts:966-977`）是 `agent-loop`、`tool-registry-native`、`tool-registry-ptc`、`webserver`、`web-runtime`、`modules`、`connection`、`headless-runner`、`acp`、`sdk-jsonrpc-server`；**缺席的 required id 被忽略**（清单是「挂了就必须活」，不是「必须挂」）；required 行 inactive → 抛 `StartupError`（message 连同所有 inactive 行一起列出）；非 required 行 inactive → 只打一条 warning，成功的兄弟行继续运行。本示例把 `tool-registry-native` 显式写成 `disabled: true`：它依赖的 `tools → systemPrompt → sessionProjections` 不在最小树里，禁用行按「缺席」处理，boot() 照常完成。

一个容易读错的 API 形状：`loader.entries()` 返回 Generator 不是数组——直接 `.find()` 会在 typecheck 报 TS2339，先 `[...ctx.loader.entries()]` 展开。

## 2 场景①：prepare + 两层 patch → 最小树 settle

**装配**——根配置刻意留空，装配全部来自 patch 层：根文件是项目自己的清单，patch 层是发行版/宿主的清单。

```yaml
# 根配置 cordis.yml 刻意留空：本示例的全部装配来自 cordis.patch.yml 与 cordis.overlay.yml。
# 这正是 dsh 的装配哲学——根文件是"项目自己的清单"，patch 层是"发行版/宿主的清单"。
[]
```

第一层（`cordis.patch.yml`，insert 五行）与第二层（`cordis.overlay.yml`，按 id 命中 hello）：

```yaml
# 第一层 patch：本示例的最小服务树。
# 依赖链：tools 注入 systemPrompt（ToolsService.static inject），
# tool-registry-native 注入 tools；本示例禁用该行（required 行按「缺席」处理），hello 注入 labMark。
- insert:
    - id: timer
      name: '@deepseek-ai/cordis-plugin-timer'

    - id: system-prompt
      name: '@deepseek-ai/dsh-system-prompt'

    - id: tools
      name: '@deepseek-ai/dsh-tools'

    # 工具注册表依赖 tools，而 tools → systemPrompt → sessionProjections 这条链
    # 不在本示例的最小树里；禁用这一行，让 required 行按「缺席」处理，boot() 照常完成。
    - id: tool-registry-native
      name: '@deepseek-ai/dsh-tool-registry-native'
      disabled: true

    # 本地插件：相对 name 锚定到本 patch 文件所在目录。
    - id: hello
      name: './src/plugins/hello.ts'
      config:
        tag: base
```

```yaml
# 第二层 patch（overlay）：非 insert 行按 id 命中已有条目，
# 对每个 key 做整体替换（vendor/include/src/patch.ts:102-105），后写的层胜出。
# 这里把 hello 的 config 整段换成新值——不是深合并，tag 直接变成 overlay-wins。
- id: hello
  config:
    tag: overlay-wins
```

**驱动**——`provideMark` 在 prepare 里提供 labMark；boot 时把两层 patch 一起递进去，然后 dump 整棵树：

```ts
const basePatch = () => loadOverlayPatches('dsh-boot-demo', PATCH)
const provideMark = (ctx: Context) => { ctx.provide('labMark', 'from-prepare') }

// ── S1 + S2：prepare 提供 labMark，两层 patch 叠加 ─────────────────────────
console.log('\n=== S1 boot(): prepare + patch + overlay → 最小树 settle ===')
const ctxA = await boot(
  'dsh-boot-demo', CONFIG,
  [...basePatch(), ...loadOverlayPatches('dsh-boot-demo', OVERLAY)],
  provideMark, BASE_URL,
)
dumpTree(ctxA)
```

**参数**——这次调用把 `boot()` 的五个形参用满（签名 `index.ts:1220-1226`），每个各管一件事：

| 形参 | 本例传值 | 管什么 |
|---|---|---|
| `binName` | `'dsh-boot-demo'` | 诊断前缀：load 失败报错与兼容性拒绝的诊断都以它开头（默认 `dsh`），落盘输出一眼认出是哪个宿主抛的 |
| `absoluteConfigPath` | `CONFIG`（`cordis.yml` 绝对路径） | 要装载的根清单；它的**所在目录**同时成为 `ctx.baseUrl`（`index.ts:1242`）——相对插件名锚定这里、不是 cwd，整目录拷走仍自洽 |
| `patches` | base + overlay 两层拼一列 | 按序叠加的 patch 层：非 insert 行按 key 整体替换、后写胜出，insert 行追加进目标 group（语义见第 3 节） |
| `prepare` | `provideMark` | 宿主钩子：`ctx.plugin(Loader)` 之后、任何配置行挂载之前跑（时点与错误标签见第 5 节）；这里先 `provide('labMark')`，hello 行挂载时服务已可见，一挂就 ACTIVE |
| `bareModuleBaseUrl` | `BASE_URL`（示例目录） | **裸包名**（不带 `./` 的如 `@deepseek-ai/dsh-tool-registry-native`）的解析基址（`index.ts:765-777`）；`./` 相对名与 `cordis:*` 内建不受它影响。封闭打包运行时必传；本例指向示例目录，从任何 cwd 启动都锚定示例自己的依赖 |

**实测**：

```text
=== S1 boot(): prepare + patch + overlay → 最小树 settle ===
[hello] ACTIVE tag=overlay-wins labMark=from-prepare
   …（略）
  tool-registry-native   (no fiber)
  system-prompt          PENDING
  tools                  PENDING
  hello                  ACTIVE
```
**机制**——依赖链 `systemPrompt → tools → tool-registry-native`、`labMark（宿主）→ hello` 就是「服务可用性驱动激活」的实体（五行职责见第 8 节的表）。patch 层对**非 insert** 行只有三句（`patch.ts:102-105`）：

```ts
    for (const [key, value] of Object.entries(overrides)) {
      if (key === 'id') continue
      target[key] = value
    }
```

树里那行 `include` 是 boot 挂的 bootstrap Include（`cordis:include` 内建），它也在审计范围内——根配置读不了同样是致命错误。

insert 行相反：追加进 group（或根），每个插入条目由 `ensureIds` 补 id（诊断与运行时寻址都靠它）。相对插件名锚定 **patch 文件所在目录**、不是 cwd（`anchorInsertedPluginNames`，`index.ts:567`），所以 patch 与插件目录要一起搬。

## 3 场景②：overlay 后写胜出（实测，不写结论）

**装配**——同上的两层，第二层只给 hello 的 `config.tag`。第一层写的是 `base`。

**驱动**——hello 插件 apply 时把收到的 config 记进 `helloReceived`（[src/seam.ts](src/seam.ts)：插件写、runner 读的测量通道），S2 直接读它，不靠日志里的一句话：

```ts
console.log('=== S2 overlay 语义：整配置替换，后写胜出 ===')
const received = helloReceived[0]
console.log(`hello 收到的 tag = ${received?.tag ?? '(unset)'}（base 层写的是 base——收到的没有它，是后写的 overlay）`)
```

**实测**：

```text
=== S2 overlay 语义：整配置替换，后写胜出 ===
hello 收到的 tag = overlay-wins（base 层写的是 base——收到的没有它，是后写的 overlay）
```

**机制**——多层叠加时同一个 key 由**后写的层**胜出（`PatchIndex` 按 patch 数组下标记录每个 key 的 owner）；「整段替换而非合并」的验证方式，就是看收到的 config 里没有 `base` 的任何残留。

## 4 场景③：required 行失败 → StartupError

**装配**——`cordis.broken.yml` 插入一个行 id 为 `agent-loop` 的坏插件。id 选 `agent-loop` 而不是随便一个，是因为它在 required 清单里：

```yaml
# fail-loud 演示层：插入一个行 id 为 agent-loop 的坏插件。
# agent-loop 在 boot() 的全局 required 清单里（app-boot/src/index.ts:966-977），
# 所以它激活失败会让整个 boot() 抛 StartupError——而不是只打一条 warning。
- insert:
    - id: agent-loop
      name: './src/plugins/broken.ts'
```

**驱动**——第三次 boot 带上这一层，捕获 `StartupError` 并打印它携带的证据：

```ts
try {
  await boot(
    'dsh-boot-demo', CONFIG,
    [...basePatch(), ...loadOverlayPatches('dsh-boot-demo', BROKEN)],
    provideMark, BASE_URL,
  )
  console.log('unexpected: boot succeeded')
} catch (error) {
  if (!(error instanceof StartupError)) throw error
  console.log(`捕获 StartupError，message 首行：${error.message.split('\n')[0]}`)
  for (const row of error.entries) {
    console.log(`  entries: id=${row.id} required=${row.required} outcome=${row.outcome.kind}`)
  }
  const failed = error.composition?.plugins.filter(p => p.state === 'failed') ?? []
  console.log(`  composition.failed = [${failed.map(p => p.id).join(', ')}]`)
}
```

**实测**：

```text
=== S3 fail-loud: required 行 agent-loop 激活失败 → StartupError ===
[hello] ACTIVE tag=base labMark=from-prepare
   …（略）
  entries: id=agent-loop required=true outcome=failed
  composition.failed = [include:agent-loop]
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 16–24 行）

**机制**——§1 的审计规则落在这场：`agent-loop` 在硬编码全局表 `requiredStartupEntryIds` 里（`index.ts:966-977`），挂了就必须激活，激活失败整个 boot() 抛 `StartupError`；非 required 行失败只 warn。

实测里 hello 先 ACTIVE 又立刻 dispose：boot 失败路径把**已挂载的兄弟行**一并回收。`StartupError` 带三份证据——`entries`（每个 inactive 行的 id/module/required/fiberState/outcome）、`composition`（dispose 前抓的树快照）、`startup`（根配置路径 + 启动期 warn/error 日志）。`composition.failed` 用带树前缀的完整 id（`include:agent-loop`）。

## 5 场景④：缺服务 PENDING → 运行时 provide → ACTIVE

**装配**——同一份 `cordis.patch.yml`，但这次**不给 prepare**：没有 labMark 服务，hello 停在 PENDING。

**驱动**——先读状态，再运行时 provide，最后读状态（不重启、不重新 boot）：

```ts
const ctxB = await boot('dsh-boot-demo', CONFIG, basePatch(), undefined, BASE_URL)
console.log(`provide 之前 hello state = ${helloState(ctxB)}`)
ctxB.provide('labMark', 'late-provide')
await ctxB.loader.await()
console.log(`provide 之后 hello state = ${helloState(ctxB)}`)
```

**实测**：

```text
=== S4 服务可用性驱动：无 prepare → PENDING → provide → ACTIVE ===
dsh-boot-demo: warning: 1 entry did not activate
   …（略）
[hello] effect#2 mount
provide 之后 hello state = ACTIVE
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 26–31 行）

**机制**——`prepare` 在 `ctx.plugin(Loader)` 之后、`mountRootInclude` 之前（`index.ts:1244-1247`）：

```ts
    await ctx.plugin(Loader)
    await prepare?.(ctx)
    stage = 'plugin tree failed to load'
    await mountRootInclude(ctx, absoluteConfigPath, patches, bareModuleBaseUrl, binName)
```

所以 prepare 里 `ctx.provide(...)` 的服务，配置树挂载时**已经可见**（S1 第一层就能 ACTIVE）；不给 prepare 也完全合法——等运行时任何人 `provide` 补齐后 Loader 自动激活。

## 6 场景⑤：dispose 逆序回收

**装配**——同一份 `cordis.patch.yml` boot 出两棵树：`ctxA`（S1 的 overlay 装配）与 `ctxB`（S4 缺 prepare 的那棵，运行时 provide 过 labMark）。两棵树里的 `hello` 都挂了**两个** `ctx.effect`（[src/plugins/hello.ts](src/plugins/hello.ts)）：挂载时各打一行 mount，卸载时各打一行 dispose。

**驱动**——S4 与 S1 两棵树先后 dispose，观察 hello 两个 effect 的撤销顺序：

```ts
await ctxB.fiber.dispose()
await ctxA.fiber.dispose()
console.log('\nBOOT_DEMO_OK')
```

**实测**：

```text
=== S5 dispose：effect 按挂载逆序回收 ===
[hello] effect#2 dispose
[hello] effect#1 dispose
[hello] effect#2 dispose
[hello] effect#1 dispose
```

**机制**——四行 dispose 是两棵树各一对：`ctxB` 的 hello（tag=base，S4 里挂的）先卸，再卸 `ctxA` 的 hello（tag=overlay-wins，S1 里挂的），每棵树内部 `#2` 先于 `#1`，逆序来自 effect 列表的回收方向。

## 7 运行

```bash
cd examples/D01-dsh-boot-demo
pnpm install             # @deepseek-ai/* 依赖（含自动安装的 peer，共 47 包）
#
pnpm start               # Node：五场景全离线，末行 BOOT_DEMO_OK
pnpm run start:bun       # Bun：不挂 ptc/subprocess，无需任何补丁，输出逐行一致
#
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
```

五个场景就是 `src/index.ts` 里的五次 boot 调用（S3 那次预期失败）。S4 那行的插件路径是 `file:///…` 绝对路径，随机器而异，其余逐行一致。 （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

`DSH_HOME` 必须在 boot 之前设置：boot 内部 `provide('dshHomePath', ...)` 供 `!!js` 表达式用；本示例把 home 收进 `<示例>/.dsh-home`（已 gitignore），整目录拷走不污染用户主目录。

## 8 文件与验证

五行最小树各自的必要性：

| 行 id | 包 | 为什么需要 |
|---|---|---|
| `timer` | `@deepseek-ai/cordis-plugin-timer` | 基础设施，effect 化的定时器 |
| `system-prompt` | `@deepseek-ai/dsh-system-prompt` | `ToolsService.static inject = ['systemPrompt']`（`core/tools/src/index.ts:100`），不挂它 tools 永远 PENDING |
| `tools` | `@deepseek-ai/dsh-tools` | 工具注册表 |
| `tool-registry-native` | `@deepseek-ai/dsh-tool-registry-native` | `inject = ['tools']`；0.2.2 起执行器与注册表分离，且行 id 在 required 清单里 |
| `hello` | `./src/plugins/hello.ts`（本地） | 本示例的观察点：`inject = ['labMark']`，labMark 由宿主提供 |

```text
D01-dsh-boot-demo/
├── package.json              # 11 依赖，全部精确 pin（peer 由 pnpm 自动补齐）
├── pnpm-workspace.yaml       # pnpm 11 设置：allowBuilds / minimumReleaseAge，不声明 packages
├── tsconfig.json             # 只做类型检查，不产出 JS（与 D05 篇逐字相同）
├── .gitignore                # node_modules/ + .dsh-home/
├── cordis.yml                # []：根配置留空
├── cordis.patch.yml          # 第一层：最小树 insert（第 2 节全文）
├── cordis.overlay.yml        # 第二层：hello config 整段替换（第 2 节全文）
├── cordis.broken.yml         # fail-loud 层：占用 required id agent-loop（第 4 节全文）
├── src/
│   ├── index.ts              # 五场景主程序，98 行
│   ├── state.ts              # helloReceived：hello 收到的 config 测量通道（第 3 节读它）
│   └── plugins/
│       ├── hello.ts          # inject labMark + 两个可逆 effect，apply 时记录 config
│       └── broken.ts         # apply 里故意抛错，只服务 fail-loud 场景
└── diagrams/                 # 装配全貌图（SVG / 交互 HTML / IR）
```

`FiberState` 是 const enum，编译后没有运行时对象；app-boot 自己就是按值镜像（`index.ts:954-957`：`PENDING=0 / ACTIVE=2 / FAILED=3 / DISPOSED=4`），本示例的 `STATE_NAMES` 数组同款（含 LOADING / UNLOADING 六个）。`pnpm install` 会补齐 `dsh-tools` 的 peer 面（llm/agent/scope/session/user-approval 等），`package.json` 里声明的只是本主题直接用到或直接引用的包。

验证即第 7 节的命令顺序；跑完 `git status` 干净——运行时状态只落在已 gitignore 的 `.dsh-home/`。

## 9 延伸阅读

启动胶水本身（`prepare` 与 `mountRootInclude` 的衔接、`auditStartupEntries` 的诊断构造、`StartupError` 的三个字段、`FiberState` 的按值镜像）：[app-boot 的 index.ts](../../sources/deepseek-harness/packages/boot/app-boot/src/index.ts)。patch 层与 include 子树的完整语义（`applyPatches`、`!!js` 标签、子树的写回）见 [C08 篇](../C08-cordis-include-patches-demo/README.md)。

## 10 本篇不覆盖

- **完整产品装配**（89 行清单、REPL、sessions/traj/info）：[D15 篇](../D15-dsh-chat-demo/README.md)；本篇是五行最小树。
- **工具管线的五段与三个事件**：[D02 篇](../D02-dsh-tool-pipeline-demo/README.md)。
- **Agent 循环**（turn/step、steer、inbox）：[D05 篇](../D05-dsh-agent-loop-demo/README.md)。
- **配置命名空间与热重载**：[D19 篇](../D19-dsh-settings-demo/README.md)。
- **启动面的其余服务**（`cmdline`、`home-paths`、`launch-environment` 的完整用法）：读 `sources/deepseek-harness/packages/boot/**`。

## 11 小结

机制主线见第 1 节，五段实测见第 2～6 节。`StartupError` 的三份证据让启动失败可离线诊断，不必复现。

上一篇：[C08 · include 与 patches：两个清单文件，父清单覆盖子清单](../C08-cordis-include-patches-demo/README.md) ｜ 下一篇：[D02 · dsh 的工具管线示例](../D02-dsh-tool-pipeline-demo/README.md)
