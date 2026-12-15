# 断点调试依赖包源码（OpenIDEA / VS Code / Zed）

要在依赖包自己的 TypeScript 源码里下断点，可行的路线只有一条：**把对应版本的源码拿到手，让运行时直接跑这份源码**。既不靠 source map 从产物回溯，也不反编译产物。

本文以 D09（`examples/D09-dsh-sandbox-demo`）在 `@deepseek-ai/dsh-tools/src/index.ts` 的 `ToolsService.execute` 下断点为例。

## 1. 要配置什么

要改的就三处：**工作目录**、**运行命令里多挂一个调试期钩子**、**调试器的「允许步入库代码」开关**。OpenIDEA / VS Code / Zed 的入口不同，但工程内文件一一对应。

### 1.1 OpenIDEA

右键 `examples/D09-dsh-sandbox-demo/src/index.ts` → **Debug**，就有调试会话：断点下在示例自己的 `.ts` 上直接能停（Node ≥ 22.18 原生类型剥离就能跑这个入口，不需要额外参数）。

要在**依赖包源码**里下断点，临时配置再改两处即可：

| 要改 | 改成什么 | 为什么 |
|---|---|---|
| **Working directory** | `examples/D09-dsh-sandbox-demo` | D09 的沙箱工作区根取 `process.cwd()`；在仓库根下跑会直接报错「找不到安全的越界写目标」 |
| **Node options** | `--import ../../runtime/debug-source-deps.mjs` | 少了它，依赖包仍从 `lib/index.js` 加载，依赖源码里的断点不会命中（路径相对工作目录解析） |

再加一个全局开关：**Settings › Build, Execution, Deployment › Debugger** → 关闭 **Do not step into library scripts**，否则单步会直接越过 node_modules。它等价于 `[debugger] skipLibraryCode = false`，模板在 [`.openidea/settings.example.toml`](../.openidea/settings.example.toml)：

```bash
cp .openidea/settings.example.toml .openidea/settings.toml
```

```powershell
Copy-Item .openidea/settings.example.toml .openidea/settings.toml
```

以上三件事仓库已经配好了一份现成的：[`.openidea/run.toml`](../.openidea/run.toml) 的 `debug:d09-dsh-sandbox-demo`，直接选它即可：

```toml
[[configurations]]
id = "debug:d09-dsh-sandbox-demo"
name = "D09 dsh-sandbox-demo · 执行边界"
kind = "node"
command = "node"
args = ["--import", "tsx/esm", "--import", "../../runtime/debug-source-deps.mjs", "src/index.ts"]
cwd = "examples/D09-dsh-sandbox-demo"
debug-adapter = "js-debug"
params = { file = "src/index.ts", nodeOptions = "--import tsx/esm --import ../../runtime/debug-source-deps.mjs", arguments = "" }
```

三个关键点：

- `debug-adapter = "js-debug"`：没有它就不是 Node 调试器。
- `args` 与 `params.nodeOptions` 两处都要写同一个 `--import`：前者是命令行本身，后者是 OpenIDEA 的 Node.js 配置表单实际下发的参数。
- 与 VS Code / Zed 的 JSON 配置不同：后两者的 `args` 只传脚本参数，钩子必须放在 `runtimeArgs`；OpenIDEA 的 `args` 是完整 node 命令行，把 `--import` 放在入口脚本前即可。

### 1.2 Zed

Zed 的调试配置是工作区级的固定列表，工程内只有一个文件：[`.zed/debug.json`](../.zed/debug.json) 的 `Z D09-dsh-sandbox-demo` 条目。

```jsonc
{
  "label": "Z D09-dsh-sandbox-demo",
  "adapter": "JavaScript",
  "type": "node",
  "request": "launch",
  "cwd": "$ZED_WORKTREE_ROOT/examples/D09-dsh-sandbox-demo",
  "program": "$ZED_WORKTREE_ROOT/examples/D09-dsh-sandbox-demo/src/index.ts",
  "runtimeArgs": [
    "--import", "tsx/esm",
    "--import", "$ZED_WORKTREE_ROOT/runtime/debug-source-deps.mjs"
  ],
  "skipFiles": ["<node_internals>/**"],
  "sourceMaps": true,
  "resolveSourceMapLocations": ["$ZED_WORKTREE_ROOT/examples/D09-dsh-sandbox-demo/**"]
}
```

四个关键点：

- `--import` 必须放 `runtimeArgs`（node 程序参数，排在 `program` 之前）；放 `args` 会被当成脚本参数传给程序。
- `skipFiles` 只写 `<node_internals>/**`。加上 `**/node_modules/**` 会让单步直接越过依赖包。
- `resolveSourceMapLocations` 必须覆盖示例目录（含 node_modules 的真实落盘路径），不要写 `!**/node_modules/**`。
- `adapter` 与 `label` 缺一个，整个调试弹窗就报错。

`.zed/debug.json` 是**生成物，不要手改**：改示例的 `start`，或改 `.zed/scripts/sync-zed-debug.mjs` 里的 `SOURCE_REDIRECT`（它决定哪些示例挂钩子），然后在仓库根目录重新生成并校验：

```bash
node .zed/scripts/sync-zed-debug.mjs         # 重新生成
node .zed/scripts/parse-zed-debug.mjs         # 按 Zed 的 schema 规则校验
node .zed/scripts/sync-zed-debug.mjs --check # 只比对，不一致 exit 1
```

### 1.3 工程内相关文件一览

| 文件 | 与调试的关系 |
|---|---|
| [`.openidea/settings.example.toml`](../.openidea/settings.example.toml) | 模板：复制为 `.openidea/settings.toml` 后 `skipLibraryCode = false`，允许步入 node_modules |
| [`.openidea/run.toml`](../.openidea/run.toml) | OpenIDEA 运行配置；D09 条目带调试钩子 |
| [`.zed/debug.json`](../.zed/debug.json) | Zed 调试配置（生成物，勿手改） |
| [`.zed/scripts/sync-zed-debug.mjs`](../.zed/scripts/sync-zed-debug.mjs) | 生成 Zed 配置；`SOURCE_REDIRECT` 决定哪些示例挂钩子 |
| [`.zed/scripts/parse-zed-debug.mjs`](../.zed/scripts/parse-zed-debug.mjs) | 按 Zed 的 schema 校验配置 |
| [`.zed/scripts/check-launch.mjs`](../.zed/scripts/check-launch.mjs) | 用配置里的真实命令行起 `--inspect-brk`，验证 Inspector 接得上 |
| [`.zed/scripts/probe-bp.mjs`](../.zed/scripts/probe-bp.mjs) | 自动断点探针：验证依赖源码断点能绑定并命中 |
| [`runtime/debug-source-deps.mjs`](../runtime/debug-source-deps.mjs) | 调试期钩子：把包根及可映射子路径导入改写到源码并转译 |
| [`.vscode/launch.json`](../.vscode/launch.json) | VS Code 的同款配置，字段语义与 Zed 一致 |

## 2. 原理

### 2.1 三条路线，只有一条走得通

| 路线 | 做法 | 结论 |
|---|---|---|
| source map 回溯 | 用产物自带的 `lib/*.js.map` 把 JS 行号映射回 `.ts` | **走不通**：`@deepseek-ai/dsh-tools` 的 `lib/index.js` 是打包产物，末尾没有 `sourceMappingURL`，`lib/` 顶层也没有 `.map`（map 只出现在 `lib/types/` 里）；`cordis` 的 `lib/index.js` 同样没有 |
| 反编译产物 | 把 `lib/index.js` 反编译成近似源码再下断点 | **不推荐**：类型、注释、原始分支意图都拿不回来，行号与真实源码对不上，调试结论不可信 |
| 下载源码直接跑 | 取同一版本的 TypeScript 源码，让运行时加载它 | **本仓库采用**：断点落在真源码上，行号、类型、调用栈全部对得上 |

先确认你要调的包属于哪一种：

```bash
cd examples/D09-dsh-sandbox-demo
node --input-type=module -e "console.log(import.meta.resolve('@deepseek-ai/dsh-tools'))"
ls node_modules/@deepseek-ai/dsh-tools/lib/*.map   # 没有输出 = 没有可用的 map
ls node_modules/@deepseek-ai/dsh-tools/src         # 有输出 = 源码随包发布
```

```powershell
Set-Location examples/D09-dsh-sandbox-demo
node --input-type=module -e "console.log(import.meta.resolve('@deepseek-ai/dsh-tools'))"
Get-ChildItem node_modules/@deepseek-ai/dsh-tools/lib -Filter *.map
Get-ChildItem node_modules/@deepseek-ai/dsh-tools/src
```

### 2.2 源码从哪来：两条下载路径

**路径 A：随包发布（`@deepseek-ai/dsh-tools` 这类）**

包的 `package.json` 里 `files` 含 `"src"`、`exports` 含 `"./src/*"`，所以装完依赖源码就已经在本地了：

```text
examples/D09-dsh-sandbox-demo/node_modules/@deepseek-ai/dsh-tools/src/index.ts
```

**路径 B：上游仓库（`cordis` 这类）**

`cordis@4.0.0-rc.15` 的 `exports` 声明了 `"./src/*"`，但 tarball 里根本没有 `src/` 目录，`lib/index.js` 也没有 map——只能去上游仓库按版本取源码。本仓库已经把两个上游按版本钉在 `sources/`（git submodule）：

```bash
git submodule update --init sources/cordis sources/deepseek-harness
```

| 快照 | 上游 | 版本 | 对应的 TS 源码 |
|---|---|---|---|
| `sources/deepseek-harness` | `github.com/deepseek-ai/deepseek-harness` | `0.3.0-rc.2` | `packages/core/tools/src/index.ts` |
| `sources/cordis` | `github.com/cordiverse/cordis` | `4.0.0-rc.15` | `packages/core/src/*.ts` |

**版本必须和安装的包对齐**，否则行号对不上。本仓库两个快照的版本与示例装到的包一致（`dsh-*` 是 `0.3.0-rc.2`、`cordis` 是 `4.0.0-rc.15`），并且实测随包发布的 `dsh-tools/src/index.ts` 与 `sources/deepseek-harness/packages/core/tools/src/index.ts` **逐字节相同**——「在包里断点」和「在上游源码里对照行号」指的是同一份代码。

### 2.3 运行时怎么跑这份源码

Node 不能直接执行 `node_modules` 里的 `.ts`（原生类型剥离会报 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），所以需要转译 + 改写解析。

[`runtime/debug-source-deps.mjs`](../runtime/debug-source-deps.mjs) 基于 `node:module` 的 `registerHooks` 做两件事：

- `resolve`：把 `@deepseek-ai/<pkg>` 的**包根**导入从 `lib/index.js` 改写到同一包内的 `src/index.ts`，也能把 `@deepseek-ai/<pkg>/<subpath>` 的 `lib/<subpath>.js|mjs` 改写到存在且同名的 `src/<subpath>.ts`（例如 `dsh-tools/pipeline`、`dsh-subprocess/control`），避免同一包的根入口与子路径分属 `src`/`lib` 两份实例；`require()` 的 `require` 条件、CommonJS format、`KEEP_BUILT` 中的包以及找不到对应源码的导入保持原入口。
- `load`：把 `node_modules` 下的 `.ts` 用 TypeScript `transpileModule` 转成 ESM，并打开 `inlineSourceMap` / `inlineSources`；不启用 `verbatimModuleSyntax`，避免把仅用于类型位置的导入保留到运行时。
- TypeScript 依次从当前 cwd 的 `package.json`、被加载文件路径和钩子所在仓库解析；找不到时只警告一次并保持 `lib` 入口，`load` 回退 `nextLoad`。钩子依赖 Node `registerHooks`（Node ≥ 22.15 / 23.5），Bun 不支持，直接加载会抛出明确错误。
- 局限：通过 `require()` 加载的包/子路径仍走 `lib/`（CJS 入口），不会重定向到 ESM 源码。

这里要分清两件事：**inline source map 不是「从 map 还原源码」**，而是转译器告诉调试器「这段生成的 JS 对应 TS 的第几行」。Node 跑的是转译后的 JS，调试器要能把你下在 `.ts` 第 556 行的断点绑到生成行上，靠的就是这条映射——它服务于「跑真源码」，不服务于「猜源码」。

钩子只在调试配置显式传 `--import` 时加载，普通 `pnpm start` 不受影响。

### 2.4 四个必须知道的边界

- **断点要下在 pnpm 的真实路径上。** `node_modules/@deepseek-ai/dsh-tools` 是符号链接，Node 上报的是真实落盘路径，符号链接路径上的断点不会绑定：

  ```bash
  readlink -f node_modules/@deepseek-ai/dsh-tools/src/index.ts
  ```

  ```powershell
  (Get-Item node_modules/@deepseek-ai/dsh-tools/src/index.ts).Target
  ```

- **会自己 spawn 的包要留在产物上。** `@deepseek-ai/dsh-subprocess-local` 的 runner 用 `import.meta.url` 的扩展名判断自己是不是 `.ts`（是就去起 `node --import tsx/esm ./bin.ts` 子进程，并依赖 monorepo 的 `tsconfig.base.json`），源码模式在独立示例里会报 `subprocess scope exited before its bootstrap consumed the launch request`。`@deepseek-ai/node-addon-system` 是原生 C 实现，没有可用的 TS 源码入口，也留在 `lib/`。钩子里的 `KEEP_BUILT` 就是排它：

  ```js
  const KEEP_BUILT = new Set([
    '@deepseek-ai/dsh-subprocess-local',
    '@deepseek-ai/node-addon-system',
  ])
  ```

- **钩子必须早于模块解析。** 静态 `import` 在当前模块求值前就解析完了，在模块体内再 `await import()` 加载钩子追不回来，还会造成部分依赖走 `lib`、部分走 `src` 的双实例问题。因此钩子只在启动命令里通过 `--import` 显式挂载（D09 的三份调试配置都已挂；见第 1 节），源码里不做条件自动加载。普通 `pnpm start` 不带这个参数，不会加载钩子。

- **改完钩子要重跑示例。** D09 正常结束的标志是最后一行 `SANDBOX_OK`。

## 3. 示例：在 D09 里断住 dsh-tools

### 3.1 步骤

1. 装依赖（每个示例是独立安装域）：

   ```bash
   cd examples/D09-dsh-sandbox-demo
   pnpm install
   ```

   ```powershell
   Set-Location examples/D09-dsh-sandbox-demo
   pnpm install
   ```

2. 找到依赖源码的**真实路径**：

   ```bash
   readlink -f node_modules/@deepseek-ai/dsh-tools/src/index.ts
   ```

   ```powershell
   (Get-Item node_modules/@deepseek-ai/dsh-tools/src/index.ts).Target
   ```

3. 在 IDE 里打开这条路径的文件，定位 `ToolsService.execute`（实测在 `src/index.ts` 第 556 行），在第一条可执行语句上设断点：

   ```ts
   async execute(input: ToolBatchInput): Promise<ToolBatchResult> {
     const root = this.selectRoot(input.agent) // 断点下在这里
   ```

   行号随版本变化，别抄历史行号；空行和注释行不是有效的断点位置。

4. 启动调试：

   - **OpenIDEA**：右键 `examples/D09-dsh-sandbox-demo/src/index.ts` → **Debug**（工作目录与 Node options 按 [1.1](#11-openidea) 调好）；或直接选运行配置 **D09 dsh-sandbox-demo · 执行边界** → **Shift+F9**
   - **Zed**：按 **F4** → 选 **Z D09-dsh-sandbox-demo**

5. 走几步即可命中：D09 的 [`src/tools.ts`](../examples/D09-dsh-sandbox-demo/src/tools.ts) 第 42 行 `await ctx.tools.execute({ ... })` 会进入 `execute` 的实现。

### 3.2 预期结果

- 断点停在 `@deepseek-ai/dsh-tools/src/index.ts` 的 `execute` 内，调用栈里的路径是 `.pnpm/.../node_modules/@deepseek-ai/dsh-tools/src/index.ts`，**不是** `lib/index.js`。
- 控制台最后一行是 `SANDBOX_OK`，示例功能没有被重定向影响。

如果想从调用点单步进入：`ctx.tools` 是 Cordis 的 traceable 代理，Smart Step Into（OpenIDEA Shift+F7）会先进 `cordis/src/utils.ts` 的 `createShadowMethod` 代理 `apply`，再进入 `dsh-tools/src/index.ts`。所以排查时优先直接在实现内下断点，别把代理层误判成源码加载问题。

### 3.3 自动探针（一条命令复现）

```bash
node .zed/scripts/probe-bp.mjs D09 @deepseek-ai/dsh-tools 556
```

探针用 `.zed/debug.json` 里的真实命令行起一个 `--inspect-brk` 进程，连上 Inspector，把 TS 行号映射成生成行再下断点。实测输出：

```text
@deepseek-ai/dsh-tools/src/index.ts 的 TS 556 行 → 生成行 505，断点绑定 1 处
断点命中：是 @deepseek-ai/dsh-tools/src/index.ts（生成行 506（断点从生成行 505 解析到这里），对应 TS 556 行）
BP_PROBE_OK label=D09 parsed=src hit=true
```

`parsed=src` 表示解析到的脚本是源码而不是产物，`hit=true` 表示断点真的命中。

顺带确认调试进程本身起得来：

```bash
node .zed/scripts/check-launch.mjs D09
```

### 3.4 换成别的包

- 包随包发布 `src/index.ts`、且不属于 `KEEP_BUILT`：把同一个 `--import <仓库根>/runtime/debug-source-deps.mjs` 加进该示例的调试配置（OpenIDEA 的 `args` + `params.nodeOptions`，VS Code / Zed 的 `runtimeArgs`）即可；钩子支持 `@deepseek-ai/<pkg>` 包根及能映射到 `src/<subpath>.ts` 的子路径导入。
- 包不发布源码（如 `cordis`）：用 `sources/` 里的上游快照当阅读与断点的依据；要让运行时真的跑这份源码，得把包指向源码（pnpm override / 工作区链接），否则运行时仍然加载产物。
- 钩子的作用范围只有 `@deepseek-ai/` 作用域下的包；要让 `cordis` 等其它包也走源码，需要扩展 `resolve` 的匹配范围，并确认它的启动方式兼容。

## 4. 排查清单

| 现象 | 检查 |
|---|---|
| 调试器不启动、语言服务器也不工作 | 项目未信任：首次打开仓库时选 **Trust Project**（Restricted Mode 下调试器不启动） |
| 断点空心、未绑定、从未命中 | 断点是否在真实路径上（`readlink -f` 或 PowerShell 的 `(Get-Item ...).Target`）、是否在可执行行；调试配置是否带了 `--import .../runtime/debug-source-deps.mjs` |
| 报错「找不到安全的越界写目标」 | 调试的工作目录不是示例目录；D09 的沙箱工作区根取 `process.cwd()` |
| 调用栈还是 `lib/index.js` | 钩子没生效：检查加载顺序、是否是对 `@deepseek-ai/` 的 ESM import、包内有没有对应的 `src/index.ts` 或 `src/<subpath>.ts`、是否被 `KEEP_BUILT` 排除，或是否为 `require()`/CJS 路径 |
| 单步直接越过依赖包 | OpenIDEA 关掉 **Do not step into library scripts**；`skipFiles` 只保留 `<node_internals>/**` |
| 映射不到行号 | `resolveSourceMapLocations` 是否覆盖依赖真实路径、有没有 `!**/node_modules/**` 排除项 |
| `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` | 把导入改成了 `@deepseek-ai/<pkg>/src/index.ts` 但钩子没生效；恢复包根导入 |
| 加钩子后子进程起不来 | 包被重定向成了源码形态（如 `dsh-subprocess-local`）；加进 `KEEP_BUILT` 后重跑 |
| `Cannot find declaration to go to` / 类型是 `any` | OpenIDEA 的 TS Server 缓存了旧状态：Restart TypeScript Server，或重开项目 |
| 依赖版本或声明对不上 | 先 `pnpm install`（不要只改 `package.json`），再重启语言服务器和调试会话 |

## 5. 相关文件

- [`runtime/debug-source-deps.mjs`](../runtime/debug-source-deps.mjs)：解析改写 + TypeScript 转译 + inline source map 钩子。
- [`.openidea/settings.example.toml`](../.openidea/settings.example.toml)（复制为本地 `.openidea/settings.toml`）、[`.openidea/run.toml`](../.openidea/run.toml)：OpenIDEA 的步入设置模板与运行配置。
- [`.zed/debug.json`](../.zed/debug.json)、[`.zed/scripts/`](../.zed/scripts/)：Zed 配置及其生成、校验、启动与探针脚本。
- [`examples/D09-dsh-sandbox-demo/src/tools.ts`](../examples/D09-dsh-sandbox-demo/src/tools.ts)：`ctx.tools.execute(...)` 调用点。
- [`sources/`](../sources/)：按版本钉住的上游源码快照。
