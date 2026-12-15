# dsh-lab —— 一文一工程的 dsh / cordis 示例集

- **cordis **:  `sources/cordis/` <https://github.com/cordiverse/cordis/tags>
- **dsh **: `sources/deepseek-harness/` <https://github.com/deepseek-ai/deepseek-harness/tags>

```sh
sources/
├── cordis/            # v4.0.0-rc.15
└── deepseek-harness/  # dsh-v0.3.0-rc.2
```

推荐 IDE: [OpenIDEA](https://openidea.sh/)——打开这个仓库前要准备什么，见下文「[用 OpenIDEA 打开这个仓库](#用-openidea-打开这个仓库)」。

## 怎么读这份示例集

**适合谁**: 想读懂 cordis 或 dsh 的实现、打算自己写插件 / 接能力包的人。
不要求你事先读过上游文档，但要求你会读 TypeScript。

**先跑起来**（每个示例都是独立工程，本目录拷走即可离线运行）:

```sh
cd examples/D01-dsh-boot-demo   # 全程离线、不需要 key 的第一篇
pnpm install
pnpm start                       # 末行打印 BOOT_DEMO_OK
```

**三条路线**，按你想解决的问题选:

| 你的目标 | 路线 |
|:--|:--|
| 搞懂 cordis 运行时本身（依赖注入、生命周期、事件、配置树） | C01 → C02 → C03 → C04 → C05 → C06 → C07 → C08 |
| 只想要一个能跑的 dsh agent | D01 → D02 → D03 → D05 → D06，再看 D15（完整终端） |
| 只想查某个技术点有没有示例 | 下面两表按主题列全了 29 篇；每篇的「本篇不覆盖」一节再指向相邻主题 |

**术语表**: 本仓反复出现的词，在第一次用到时会就地解释；下面是最常见的一批——
[cordis 侧](https://deepseek-harness.github.io/deepseek-harness/reference/cordis-primer)
的官方入门页「五个核心概念」与本仓 C01 的词汇表同序。

| 词 | 一句话 |
|:--|:--|
| **插件**（plugin） | 带 `inject` / `apply(ctx)` 的函数或对象；ESM 导出整体就是一个插件 |
| **上下文**（ctx） | 服务的容器；一个 Service 占据稳定的 `ctx.<key>` |
| **inject** | 声明服务依赖；依赖没就绪时插件停在 PENDING，不启动 |
| **effect** | 可逆副作用: `ctx.effect()` / `ctx.on()` 装的东西，卸载时自动撤销 |
| **fiber** | 一个插件在运行时的那一份「实例」，有六态（见 C02） |
| **epoch** | fiber 的状态指纹: 修订号 + 各依赖 impl 的 uid；缺一个依赖就整体失效 |
| **entry / 行** | 配置树（`cordis.yml`）里的一行，一个插件声明 |
| **realm / 域** | 一把服务键对应的世界；同名服务要共存就各占一个 realm（见 C04） |
| **turn / step** | turn = 一轮对话；step = turn 内一次「模型请求 + 工具执行」（见 D05） |
| **section** | 系统提示词的一段，带 `order` 决定拼接次序（见 D03） |

**两个 cordis，别搞混**: C 系示例跑的是**上游** cordis `4.0.0-rc.15`；D 系示例跑的是
**dsh 内置的 fork** `@deepseek-ai/cordis` `4.2.0`。两者机制同源，但有几处命名与键名不同
（`ctx.use()` vs `ctx.plugin()`、`std:timer` vs `timer` 等）——第一次跨系时看
[D01 篇](examples/D01-dsh-boot-demo/README.md) 开头的对照表。

## 三层结构（同心）

自内而外: **cordis**（运行时内核 + built-in 插件系）→ **dsh**（官方能力包，每个都是
cordis 插件）→ **dsh-lab**（29 个独立示例 + 自写插件）。插件分布的读法: 官方包与自写件
（`anthropic-compat`、`safety-guardrail`、`word_count` 等）在 cordis 眼里没有区别，
都经各示例的装配清单挂成插件，卸载时 effect 自动回收。

![三层结构: 可替换的示例与自写插件 → dsh 官方能力包 → cordis 运行时内核](diagrams/stack-rings.svg)

## 示例索引

目录名带分组编号: cordis 系 **C01–C09**、dsh 系 **D01–D20**，按下面两表的阅读顺序排列；
根层代跑脚本名保持不带编号（`example:<name>`）。编号规则与**唯一登记表**在
[INDEX.md](INDEX.md)（只增不改、不复用；旧编号 `01`…`22` 的对照也在那里）。
新增 / 修改示例沿用同一套结构（机制 → 场景四拍 → 运行 / 本篇不覆盖 → 小结），版本口径见下文「[版本面](#版本面)」；

### Cordis 运行时（9）

| 示例 | 主题 |
|:--|:--|
| [C01-cordis-seam-demo](examples/C01-cordis-seam-demo/README.md) | seam: 服务/事件/配置/ effect 四种接缝 |
| [C02-cordis-fiber-demo](examples/C02-cordis-fiber-demo/README.md) | fiber: 一个插件的一生（生命周期） |
| [C03-cordis-events-demo](examples/C03-cordis-events-demo/README.md) | 事件: 五种派发模式与中间件链 |
| [C04-cordis-isolate-demo](examples/C04-cordis-isolate-demo/README.md) | isolate: 同名服务，两个世界 |
| [C05-cordis-loader-demo](examples/C05-cordis-loader-demo/README.md) | spec: 配置行到 Fiber |
| [C06-cordis-hmr-demo](examples/C06-cordis-hmr-demo/README.md) | HMR: 原位替换，Fiber 身份不变 |
| [C07-cordis-context-derive-demo](examples/C07-cordis-context-derive-demo/README.md) | Context 派生: extend / intercept / mixin / accessor + `ctx.use` 四种插件形态 |
| [C08-cordis-include-patches-demo](examples/C08-cordis-include-patches-demo/README.md) | include 与 patches: 两个清单文件、父清单覆盖子清单、写回落点、`!!js` |
| [C09-cordis-app-demo](examples/C09-cordis-app-demo/README.md) | 用 cordis 写一个小应用: 队列 + worker + 审计 + 心跳 |

### DeepSeek Harness（20）

| 示例 | 主题 |
|:--|:--|
| [D01-dsh-boot-demo](examples/D01-dsh-boot-demo/README.md) | boot() 声明式装配: 最小树、overlay、fail-loud |
| [D02-dsh-tool-pipeline-demo](examples/D02-dsh-tool-pipeline-demo/README.md) | 工具管线: 注册、可见性、执行前后策略、三个工具事件、presentation/toolOrder |
| [D03-dsh-context-demo](examples/D03-dsh-context-demo/README.md) | 上下文装配与经济学: section、计量、裁剪、溢写 |
| [D04-dsh-llm-adapter-demo](examples/D04-dsh-llm-adapter-demo/README.md) | 模型接入层: 自写适配器与 llm/stream 接缝 🔑 |
| [D05-dsh-agent-loop-demo](examples/D05-dsh-agent-loop-demo/README.md) | Agent 循环干预: turn/step、steer、inbox、取消 |
| [D06-dsh-session-demo](examples/D06-dsh-session-demo/README.md) | 会话日志: append-only、JSONL、恢复、v0→v4 迁移链、telemetry 后端 |
| [D07-dsh-trajectory-probe-demo](examples/D07-dsh-trajectory-probe-demo/README.md) | Trajectory 探针: 事件流折叠成 turn 大纲 |
| [D08-dsh-hitl-demo](examples/D08-dsh-hitl-demo/README.md) | 人机协作（HITL）: 审批、提问、命令、todo |
| [D09-dsh-sandbox-demo](examples/D09-dsh-sandbox-demo/README.md) | 执行边界: 沙箱、观察策略、权限预设、持久终端与平台差异 |
| [D10-dsh-subagent-demo](examples/D10-dsh-subagent-demo/README.md) | 委派: spawn、fork、归属与深度预算、四个外部 driver 探测 |
| [D11-dsh-jobs-demo](examples/D11-dsh-jobs-demo/README.md) | 长期运行: jobs、goal、PTC、workflow、deliverables 与 workspace 归属 |
| [D12-dsh-skills-mcp-demo](examples/D12-dsh-skills-mcp-demo/README.md) | 外部能力: skill、工作区指令、MCP、web、hooks、extensions、ACP 握手 |
| [D13-dsh-storage-demo](examples/D13-dsh-storage-demo/README.md) | 结构化状态四归属: 存储域、附件、凭据、引用 |
| [D14-dsh-guardrail-demo](examples/D14-dsh-guardrail-demo/README.md) | 自写安全护栏: 四种决定 + guard 组的 timeout / repeat-reminder |
| [D15-dsh-chat-demo](examples/D15-dsh-chat-demo/README.md) | 完整交互式终端: chat / sessions / traj / info / scenarios 🔑 |
| [D16-dsh-perf-metrics-demo](examples/D16-dsh-perf-metrics-demo/README.md) | 流式性能与 token 统计: TTFT / TPOT / ITL / E2E + token-meter 🔑 |
| [D17-dsh-scope-demo](examples/D17-dsh-scope-demo/README.md) | scope 两级隔离: createScope / scopeTarget / ScopedLayers，与 isolate 的分工 |
| [D18-dsh-web-host-demo](examples/D18-dsh-web-host-demo/README.md) | 宿主与网关面: host-webserver、api-gateway、typert 两侧 |
| [D19-dsh-settings-demo](examples/D19-dsh-settings-demo/README.md) | 配置命名空间: dsh-settings、schemastery 校验、热重载 |
| [D20-dsh-reliability-demo](examples/D20-dsh-reliability-demo/README.md) | 三条可靠性策略: llm-retry、工具超时、三种压缩 provider |

🔑 = 真实模型调用路径需要 `LLM_API_KEY`（示例目录自己的 `.env`，模板见 `.env.example`）。
缺 key 时相关路径**明确失败**（fail-loud），机制路径不受影响。
**D16 有离线路径**（`pnpm run telemetry`: S6–S8 不需要 key），其余 🔑 篇的机制路径也不需要 key。

## 快速开始

安装器与运行器按 DSH 本体的做法: **pnpm 安装 + tsx 加载 Node 侧 .ts**（`bun` 原样跑 TS）。
pnpm 用 Corepack 或 `npm i -g pnpm` 装好即可（版本见 `packageManager` 字段）。

```powershell
pnpm run install:all                # 遍历 29 个示例逐个 pnpm install
pnpm run example:dsh-boot-demo      # 代跑任一示例的 start（Node，经 tsx）
pnpm run example:dsh-boot-demo:bun  # Bun 变体
pnpm run verify                     # 仓库级双运行时校验（见下）
```

也可以直接进入任一示例目录独立操作（这才是常态）:

```powershell
Set-Location examples/D01-dsh-boot-demo   # 全程离线、不需要 key 的第一篇
pnpm install
pnpm start         # Node --import tsx/esm；pnpm run start:bun 走 Bun
pnpm run typecheck
```

每个示例的脚本面统一: `start` / `start:bun` / `typecheck`，按需另有:

- `test` / `test:bun`: 24 个示例带断言（C01 4 / C02 4 / C03 5 / C04 3 / C05 2 / C06 3 / C07 6 / C08 5 / C09 6 / D02 16 / D04 13 / D05 5 / D06 3 / D09 6 / D10 5 / D11 6 / D12 8 / D14 8 / D15 28 / D16 28 / D17 14 / D18 13 / D19 8 / D20 6 条）；`verify` 会跑其中的 Node 侧，Bun 侧留给 `test:bun` 手动/全量跑；
- `mechanism` / `mechanism:bun`: `dsh-llm-adapter-demo` 的无 key 脚本化适配器路径；
- `info` / `sessions` / `traj`（各带 `:bun`）: `dsh-chat-demo` 的装配探针、会话列表与轨迹回看。

## 用 OpenIDEA 打开这个仓库

OpenIDEA 不是必须的（任何编辑器都能读代码）。仓库带三份调试清单：`.vscode/launch.json` 有 29 条，VS Code 可直接使用，OpenIDEA 也可在 **Run › Edit Configurations…** 里用 **Import Run Configurations from .vscode/launch.json** 导入；`.openidea/run.toml` 是 OpenIDEA 原生清单，29 条已按 `cordis（C01–C09）` / `dsh（D01–D20）` 分组，打开项目后可直接在运行配置里选；`.zed/debug.json` 是 Zed 清单（见下文「在 Zed 中调试」）。每条配置都把 `cwd` 钉在示例目录，并复刻该示例 `package.json` 里 `start` 的 Node 侧命令行：C01–C05 / C07 / C09 走 `node node_modules/cordis/bin.js`，C06 走 `node --expose-internals src/host.ts`，C08 走 `node src/index.ts`，D01–D20 走 `node --import tsx/esm src/index.ts`（D09 额外带调试钩子 `--import .../runtime/debug-source-deps.mjs`，D11 额外带 `--no-warnings`，D15 是 `src/cli/bin.ts chat`）。打开仓库前按下面五步准备，否则会遇到「能看代码，但跑不了、调试器连不上」。

1. **先装好运行时**。OpenIDEA 只负责启动配置和调试器，Node / pnpm 要系统自带：Node ≥ 22.18（含 `node:sqlite`）、pnpm ≥ 11，Bun ≥ 1.4.4 只在跑 `start:bun` 时需要。`pnpm run runtime:status` 会报解析到哪、版本是否达标。
2. **信任这个项目**。OpenIDEA 默认对未信任的目录显示 `Restricted Mode`，语言服务器、运行配置、调试器全部不启动。首次打开时对话框选 **Trust Project**；已经打开过则在横幅上点 **Trust Project**，或到 **Settings › Security › Project Trust** 里把 `dsh-lab` 加进信任列表。信任状态是用户级配置，项目里任何文件都不能代替它。
3. **展开 `sources/` 子模块**（可选，但校验和出处闸需要）。`sources/cordis` 与 `sources/deepseek-harness` 是 gitlink，首次克隆后是空目录。跑一次 `git submodule update --init sources/cordis sources/deepseek-harness`；如果只想让 `verify` 的出处闸不再报「未初始化跳过」，至少把 `deepseek-harness` 拉下来（约 500 MB）。不拉也能跑示例，只是 README 里指向 `sources/` 的出处行无法机检。
4. **装示例依赖**。每个示例是独立安装域，根目录没有 `node_modules`：`pnpm run install:all` 一次装齐 29 份。只跑某一篇时进它的目录 `pnpm install` 即可。依赖没装时调试项会明确报找不到入口或模块，这正是最常见的报错。
5. **允许步入依赖包**。OpenIDEA 的 `js-debug` 默认把 `skipLibraryCode` 当作 `true`，自动生成 `skipFiles: ["<node_internals>/**", "**/node_modules/**"]`，F7 会直接跳过依赖包。到 **Settings › Build, Execution, Deployment › Debugger** 取消 **Do not step into library scripts**。仓库提供模板 [`.openidea/settings.example.toml`](.openidea/settings.example.toml)；复制为 `.openidea/settings.toml`（该本机文件被 `.gitignore` 忽略）后即写入 `[debugger] skipLibraryCode = false`，换机器或该文件被清掉时按此处理。`.vscode/launch.json` 里的等价设置是 `skipFiles: ["<node_internals>/**"]`（不跳过 `node_modules`）与 `resolveSourceMapLocations: ["${workspaceFolder}/**"]`（覆盖依赖包的真实路径）。

装好后在运行配置下拉框选一个示例，按 **Shift+F9**（OpenIDEA Debug）/ **F5**（VS Code）启动。命中断点后按 **F7**（OpenIDEA Step Into）/ **F11**（VS Code）可进入 `node_modules` 里的 `cordis` / `@deepseek-ai` 代码；pnpm 把包放在 `.pnpm/.../node_modules/...`，调用栈显示真实路径。D15 的 chat REPL 要读 stdin：`.vscode/launch.json` 与 `.zed/debug.json` 显式设置 `console: integratedTerminal`；`.openidea/run.toml` 没有 console 字段，OpenIDEA 下按 IDE 默认方式启动，在 Terminal 工具窗口输入。

依赖包的 `lib/index.js` 是打包产物、没有可用 source map 时，只靠 `resolveSourceMapLocations` 仍进不了 `src/index.ts`。D09 的三份调试配置（VS Code / OpenIDEA / Zed）额外带了 `--import .../runtime/debug-source-deps.mjs`：它把 `@deepseek-ai/<pkg>` 根导入（以及能映射到 `src/<subpath>.ts` 的子路径）解析到随包发布的 TypeScript 源码，并自带 TypeScript 转译与 inline source map，因此可以直接在真实路径 `node_modules/.pnpm/.../src/index.ts` 下断点（已实测 `dsh-tools/src/index.ts` 的 `execute()` 与 `register()`）；其他示例需要时，VS Code / OpenIDEA 把同一个 `--import` 放到对应配置的入口脚本前即可（Zed 见下文生成器说明）。完整原理、Cordis 代理层说明与排查清单见 [断点调试依赖包源码](docs/debugging.md)。

两点与 VS Code 不同：

- 调试适配器是 **vscode-js-debug**，首次调试 JS/TS 时如果提示未安装，点 **Install and Debug**（装在 IDE 自己的工具目录，不需要全局 npm 权限）。
- 语言服务器是 **vtsls**，同样首次打开 TS 文件时会提示安装；它需要 `npm` 或 `pnpm` 在 `PATH` 上。

## 在 Zed 中调试

仓库开了 `.zed/debug.json`，一条配置对一个示例（29 条，label 形如 `Z D09-dsh-sandbox-demo`）：在任意示例源码上按 **F4** 打开「新进程」弹窗，选对应的 `Z <示例目录名>`；断点直接停在示例的 `.ts` 源码上。`program` / `args` / `runtimeArgs` 抄自各示例 `package.json` 里 `start` 的真实命令行，`cwd` 钉在示例目录——不要手改，改完 `start` 后在仓库根目录跑 `node .zed/scripts/sync-zed-debug.mjs` 重新生成，再跑 `node .zed/scripts/parse-zed-debug.mjs` 按 Zed 的 schema 规则校验（`sync-zed-debug.mjs --check` 只比对不写入）。

想从 D09 的断点**步入依赖包源码** `@deepseek-ai/dsh-tools/src/index.ts`：该包的 `lib/index.js` 是打包产物且没有 source map，所以 D09 的三份配置都额外挂了调试钩子（OpenIDEA：`--import ../../runtime/debug-source-deps.mjs`，VS Code：`--import ${workspaceFolder}/runtime/debug-source-deps.mjs`，Zed：`--import $ZED_WORKTREE_ROOT/runtime/debug-source-deps.mjs`）；它把 `@deepseek-ai/<pkg>` 根导入（以及能映射到 `src/<subpath>.ts` 的子路径）解析到随包发布的 TypeScript 源码，并转译出带 inline source map 的 ESM。直接在那个 `src/index.ts` 下断点即可命中，但 `@deepseek-ai/dsh-subprocess-local`（其 runner 靠 `import.meta.url` 判断 `.js`/`.ts` 来起子进程，源码模式会起不来）与 `@deepseek-ai/node-addon-system`（原生实现，没有可用的 TS 源码入口）必须留在 `lib/`，钩子里已有 `KEEP_BUILT` 排除。其他示例需要时，VS Code / OpenIDEA 按对应形式把同一个 `--import` 放到入口脚本前；Zed 把示例目录名加入 `.zed/scripts/sync-zed-debug.mjs` 的 `SOURCE_REDIRECT` 集合后重新生成，不要手改 `.zed/debug.json`。完整做法、自动化探针与判定清单见 [断点调试依赖包源码](docs/debugging.md)。

## 双运行时

- **Node ≥ 22.18**（实测 v26.12.1，入口经 `node --import tsx/esm` 加载 .ts）与
  **Bun ≥ 1.4.4** 全部验证等价；`start:bun` 仍是 `bun src/...`，两条入口互不叠加。
- 工具链口径与 DSH 本体一致: **pnpm 11.28.5**（`packageManager`，`pnpm-lock.yaml`）+
  **tsx 4.23.15**（每个 dsh 示例的 devDependency）。tsx 只接管 Node 侧的 .ts 加载，
  不做类型检查（`typecheck` 仍由 tsc 把关）；子进程不继承该 loader，仍走 Node 原生类型剥离。
- pnpm 11 的配置只认 `pnpm-workspace.yaml`: 每示例一份，只放 `allowBuilds`（放行 esbuild /
  koffi / node-pty 等安装脚本）与 `minimumReleaseAge: 0`（rc 包发布当天可装），
  不声明 `packages`——29 个示例仍是 29 个独立安装域，不做依赖提升。
- Bun 与 dsh 的两条缝（`node:module.stripTypeScriptTypes` 缺失、subprocess runner
  的 `--` 分隔符被吞）由需要它们的三个示例（`dsh-chat-demo`、`dsh-jobs-demo`、
  `dsh-sandbox-demo`）**自带迷你 runtime 层**在加载期修补，
  不改 `node_modules`；根 `runtime/` 保留同一套 shim 与契约校验作为参照。
- `pnpm run runtime:status` 报告两套运行时解析到哪、版本是否达标；
  `pnpm run check:shim` 校验 Bun shim 仍满足上游 `slice(35, -2)` 位置契约。

## 仓库级校验

`pnpm run verify` 遍历 `examples/`，每个示例跑 **typecheck + start（Node + tsx）+ start:bun（Bun）**。
基线是 29 × 3 = 87 项；**另有 `test` 脚本的 24 个示例各多跑一项断言**（+24），再加 **6 项仓库级静态闸**
（`check:deprecated` + `check:index` + `check:readme` + `check:provenance` + `check:diagram` + `check:links`，见下），
合计 117 项，末行打印:

```text
RUNTIMES_VERIFY_OK runtimes=2 checks=117
```

另有一条**独立的输出闸** `pnpm run check:outputs [示例名…]`: 重放每个示例的 Node / Bun 入口，
按与 `capture:outputs` 相同的归一化（去 pnpm 横幅、CRLF → LF）与 `runtime/out-*.txt` 逐行比对，
并检查两份输出是否逐行一致（C06 这类声明的运行时分支除外）；末行 `OUTPUTS_CHECK_OK checks=N`。
它耗时与再跑一遍 verify 相当，所以不并进 verify，提交前按需跑；
改过示例行为或重新落盘后必须跑一次。落盘输出要求跨平台可比: 路径分隔符、随机 id、墙钟计数
必须在示例里归一（C06 / C09 已按这个口径处理）。

缺 key 时 🔑 示例的 start 按「明确失败」计入报告（△ 行，设计行为）而非静默跳过——
但 △ 豁免**以报错特征为凭**: 只有输出匹配已知缺 key 报错（`缺少 LLM_API_KEY` /
`MISSING_CREDENTIAL`）才计 △；缺 key 却冒出别的报错（代码 bug、缺依赖、Bun 崩溃）
照常 ✗ 并让整轮失败。配好 `.env` 后重跑应转为真实通过。任何非 key 失败都会以
`RUNTIMES_VERIFY_FAILED` 非零退出。

另有 `pnpm run check:copies`: 把「成对拷贝的文件应保持一致」变成可执行的漂移守卫——
bun-shim（根 / D11 / D15 三份）、spawn（根 / D15）、bun-preload（根 / D15）、anthropic-compat
（D04/D15/D16，含测试）、safety-guardrail（D14/D15，含测试）归一化后逐行比对（D11 的 preload
是五缝超集，另做包含性检查），任何副本间漂移非零退出。

`pnpm run check:deprecated` 是**「示例不得调用上游已废弃的 API」守卫**（已并入
`verify` 的首行 `repo check:deprecated`）。事实来源是各示例**已安装**的
`@deepseek-ai/*` 包 `.d.ts` 里的 `@deprecated` 标记——上游新增废弃项时守卫自动跟上，
不靠手抄名单；没装依赖时回落到与 0.3.0-rc.2 对齐的兜底清单。扫描范围是 `dsh-lab/`
全树（源码 + 示例 README），排除 `node_modules/`、`diagrams/`（archify 产物）、
`.dsh-home/`、`.cordis/`。某一**行**里写 `check-deprecated:allow` 即豁免该行；
成段列举时用 `check-deprecated:allow begin` / `check-deprecated:allow end` 包住整段。
豁免用于「故意提到废弃 API 名字」的地方（讲迁移原因时）。当前 0.3.0-rc.2 命中 13 个符号:

<!-- check-deprecated:allow begin -->
`Session.eventAt/snapshotEvents/ownEvents`（`dsh-session` 与 `dsh-session-store` 两处声明）、
`sessionProjections.stateOf/snapshot/snapshotData`、`cordis-plugin-timer` 的
`ctx.setTimeout/ctx.setInterval`、`agent/request` waterfall、`sessionController.page()`。
<!-- check-deprecated:allow end -->

`pnpm run check:index` 是**编号守卫**: 目录名 `[CD]NN-…`、`INDEX.md` 的现行编号表、
README 首行 `# <编号> · …`、README 的「本篇不覆盖」一节四者必须互相咬合；任一漂移就非零退出。
它也是 `verify` 的第二道仓库级闸（排在 `check:deprecated` 之后、示例实跑之前）。

`pnpm run check:readme` 是**README 结构闸**（`verify` 的第三道）: 必需章节（机制 / 场景 / 运行 /
本篇不覆盖 / 小结）、场景四拍（装配 → 驱动 → 实测 → 机制）、页脚、实测片段克制
（场景节 ```text 块 ≤ 8 行，**只略重复行、结论所在那一行必须留下**）、图表引用完整，
外加两条新增: **导语标准块**（开头 40 行内要有「先跑起来 / 学完你能 / 前置」）与
**源码路径可解析**（README 提到的 `src/*.ts` 必须真实存在，挡住改名后的残留）。

`pnpm run check:provenance` 是**出处闸**（`verify` 的第四道）: D02–D20 的 README 给每个代码块标一行
`出处: `examples/…/src/index.ts:105-115`（锚点 [K2] 在 :99）`，源码里对应位置有稳定锚点
`// [K2] 一句话`。闸门查八件事: 锚点与「0 知识点清单」双向一致、出处路径与区间可解析、
**区间必须逐字包含那个代码块**（源码里多出的注释行可跳）、声明的锚点确实在那一行、
考点行引用的编号都在清单里，外加三条防漂移: **清单「在哪看」列的行号必须正好落在锚点那一行**、
**正文内联 `文件:行号` 不得越界或整段指向空行**、**清单每个 K 至少被一个考点行点到**
（列了却没人考 = 出题意图缺口）。行号会随注释增减漂移，锚点不会——读者按锚点搜永远找得到，
所以两样都写: **行号负责「现在在哪一行」，锚点负责「以后也找得到」**。

`pnpm run check:links` 是**链接闸**（`verify` 的第六道）: 仓内所有受版本管理的 Markdown 里每一个相对链接都要在磁盘上存在；`sources/` 链接在子模块就位时逐个校验；「延伸阅读」小节
不得指向裸 `.ts` 文件（正文说「在 X 一篇里讲」，链接就得是那一篇）；指向 GitHub 的外链
必须钉住 tag 或 commit，不能指向会漂移的分支。

`pnpm run check:diagram` 是**示意图闸**（`verify` 的第五道）: 三件套齐平、type 词表、
规范色板、README 引用。另有 `pnpm run diagram:arrows:check` 把**走线违规**（穿盒、切向、
端点不贴边）也纳入判据——这条规则早期只对「切向」重排，「穿盒」被算出来却无人上报，
于是 D17 有一条横穿节点的连线一直被判「合规」。

守卫是**两层**: 静态层扫源码（上面这条）；运行时层由 `verify` 顺带做——示例实跑输出里
出现上游的废弃警告（`… is deprecated; …`）就算该行失败，用来兜住静态扫不到的**间接**
调用（插件内部、装配时装配的组件自己调了废弃路径）。示例自身不打印 "deprecated" 字样，
不会误伤。

已知平台问题（不随文档改动）: D09 / D11 的沙箱 ACL 与 D12 的 hook 子进程在 Windows 上失败，
D16 的真实调用需要可达网关——这几项 ✗ 是平台既有问题，其余平台（macOS arm64 / Linux x64）全绿。


## 示例配图

29 个示例各带示意图，嵌在各自 README 的开头: 节点是示例代码里的真名（函数、服务、插件文件、行 id），连线是调用、依赖或数据流，箭头从盒子边缘垂直进出、只走直线段（斜对角节点之间走正交折线）。交互版 HTML 与 IR 源一并放在示例的 `diagrams/` 下。**用色全仓统一**: 颜色由节点的语义 type（服务 / 驱动 / 清单 / 外部 / 事件 / 边界）决定，唯一事实源是 [`runtime/diagram-palette.mjs`](runtime/diagram-palette.mjs)。C 系九篇的**架构类图**（代码地图 / 装配 / 原理）统一由本仓渲染器从 IR 生成；时序与状态机图保留 archify 产物的图面语义。

```text
examples/<NN-name>/diagrams/<slug>.<type>.json   # IR 源（事实源）
        │ runtime/diagram-render.mjs（pnpm diagram <示例目录> <slug> [type]）
        │   ├─> diagrams/<slug>.html              # 交互版（明暗主题切换）
        │   └─> diagrams/<slug>.svg               # README 嵌的就是这份
        └─ diagram-arrows: 走线门禁与几何后处理（pnpm diagram:arrows:check）
```

重画某一张:

```sh
node runtime/diagram-render.mjs D01-dsh-boot-demo boot-assembly architecture
```

渲染器读 IR（components 的 pos/size、connections 的端点与标签）直接产出 SVG 与 HTML: 配色按语义 type 从色板取（light / dark 两套主题），折线在生成时就满足走线约定。IR 写错（type 不在词表、连线端点不存在、组件缺 pos/size）会在渲染或门禁处挡住。

走线约定（`runtime/diagram-arrows.mjs` 的判据；对生成物随时可查）:

1. **纯直线折线**: 没有贝塞尔圆角钩子，拐角就是拐点，重复点去掉；
2. **端点贴边框**: 起点落在源盒子边框、终点落在目标盒子边框，离圆角至少 16px；
3. **垂直进出**: 首段垂直于出发边、末段垂直于到达边。斜对角摆放的两个盒子，直连会以相切角度贴边出发/到达——这正是要重排成正交折线的情形；
4. **不穿盒、不贴边**: 线段不穿任何节点内部，也不沿节点边框平行擦过（≤6px）；
5. **落点不重合**: 同一目标边上的两个箭头错开至少 6px，避免两个箭头叠成一个；
6. **标签跟线**: 被重排的连线，标签挪到最长一段旁边；标签底色不压其他连线、不压节点；
7. **不交叉、不共点**: 两条线不能在中间交叉，也不能一条的端点搭在另一条上（T 形接头）——那种画法读起来像「同一条线分叉」。两条线要分开走边 / 分开走列；`check:diagram` 已把这条纳进机检（存量只余 D18 在基线里）。

全量检查 / 修正（`--check` 只报不改，需要修正则 exit 1）:

```sh
pnpm diagram:arrows:check   # 走线门禁: 检查 examples/ 与根 diagrams/
pnpm check:diagram          # 三件套齐平、type 词表、规范色板、连线不交叉、README 引用（随 verify 执行）
pnpm diagram:arrows         # 就地修正 HTML 与同名 SVG
```

## 版本面

依赖按归属分三层，而不是一条单向版本栈: **开发机环境**（仓库不携带——Node/Bun、pnpm 与
registry 出口、Node 侧的 tsx loader）、**框架依赖**（registry 上解析出的精确版本: cordis 双线 +
`@deepseek-ai/*`）、**示例依赖**（28 个示例各自的 `package.json`、`pnpm-lock.yaml` 与
`pnpm-workspace.yaml` 设置、`node_modules`、`runtime/`、`.env`）。两条流向要分开读: 虚线是
**安装期**（pnpm install 逐示例解析、落盘成 28 份独立副本，没有 workspace 提升），实线是
**运行期**（`node --import tsx/esm` 执行入口 → `boot()` 装配包树 / cordis loader → 调用 Node
内置 API；`start:bun` 则是 bun 原生跑同一份 .ts）；图底那条长线是「示例跑在开发机运行时上」，
同样属于运行期，不是依赖注入。

![版本与依赖: 开发机环境 → 框架依赖 → 示例依赖](diagrams/version-deps.svg)

[交互版](diagrams/version-deps.html) · [IR 源](diagrams/version-deps.architecture.json)

- **安装期 / 运行期**的工具链口径与 DSH 本体一致，细节见上文「双运行时」与「快速开始」:
  pnpm 逐示例独立安装（不共享、不提升、精确锁定），Node 侧经 tsx 加载 .ts，Bun 原生跑同一份。
- **例外与缝**: `dsh-invariants` 停在 0.2.0-rc.2（peer 声明 cordis ~4.0.4），由
  `pnpm-workspace.yaml` 的 `peerDependencyRules.allowedVersions` 放行（替代 npm 的
  `legacy-peer-deps`）；Bun 的两缝见「双运行时」。

---

其他语言移植

- https://github.com/dshbox/cordis-rs
- https://github.com/tr1v3r/cordis-go
