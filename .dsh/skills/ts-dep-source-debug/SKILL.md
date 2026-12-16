---
name: ts-dep-source-debug
description: 为任意 TypeScript/Node 工程（含多示例/多子工程目录，可批量一次完成）取得依赖包真实源码，并配置 IDE（OpenIDEA / VS Code / Zed）断点调试依赖包内部代码。自动判定依赖是否自带 src / sourcemap / 需按版本取上游仓库，自动 install、克隆、挂调试钩子、生成 launch 配置。用户说"在依赖包里下断点""步入 node_modules 源码""下载依赖包源码调试""断点不命中依赖库"时使用。跨平台（Linux/macOS/Windows）。
---

# TS 工程依赖包源码下载 + 断点调试

原则：**拿到同版本源码，让运行时直接跑它**。不靠产物 sourcemap 回溯（多数打包产物没有），不反编译（行号对不上）。

脚本在本目录 `scripts/`（下称 `$S`），纯 node + git，无第三方依赖，Windows/macOS/Linux 通用：

| 脚本 | 作用 |
|---|---|
| `setup-dep-debug.mjs` | **一键编排（优先用）** |
| `prepare-all.mjs` | 批量：对根目录下所有子工程一次完成 install + 判定 + 克隆 |
| `fetch-dep-source.mjs` | 判定包形态 + 按版本克隆上游源码（可单独用，`--json`） |
| `debug-source-deps.mjs` | 调试钩子：把依赖的 `lib` 入口改写到 `src` 并转译（Node ≥ 22.15 / 23.5；Bun 不支持） |

## 一键用法

```bash
node $S/setup-dep-debug.mjs <pkg>... --cwd <工程> [--program src/index.ts] [--keep a,b] [--ide vscode,zed,openidea] [--link] [--no-install] [--dry-run]
```

自动完成：识别包管理器（`packageManager` → lockfile：pnpm/yarn/npm/bun）→ 缺依赖 `install`、缺 `typescript` 则 `add -D` → 判定形态并克隆上游源码到 `.debug-sources/`（自动写入 `.gitignore`）→ 钩子复制到 `<cwd>/runtime/` → 幂等合并 `.vscode/launch.json`、`.zed/debug.json`、`.openidea/run.toml`（含注释而解析失败时写 `*.dep-debug.json` 不覆盖原文件；合并前留 `.bak`）。

形态 `kind`：
- `shipped-src`：包自带 `src/*.ts` → 靠钩子让运行时跑 src。
- `sourcemap`：产物 `.map` 含 `sourcesContent` → IDE 直接回溯，无需钩子。
- `need-upstream`：都没有 → 按 tag（`v<ver>`/`<ver>`/`<name>@<ver>`…）或 `gitHead` 浅克隆到 `.debug-sources/<pkg>@<ver>/`，用于阅读与对照行号。**找不到对应版本会报错而不是落到默认分支**（行号会漂移；确需则 `fetch-dep-source.mjs --allow-head`）。

`--link`：让运行时真跑上游源码——先备份 `package.json` 与 lockfile，再按包管理器语法（pnpm `link:` / npm `file:` / yarn `portal:`）指向克隆；包需构建时只提示不擅自 build。调试完 `node $S/setup-dep-debug.mjs --restore --cwd <工程>` 还原并重装。

执行建议（agent）：先 `--dry-run`（注意仍会跑抓取）再正式执行；结束后告诉用户选哪个调试配置，并按下节取真实路径。

## 完成判据（agent 必须逐项给证据，缺一视为未完成）

1. 每个目标包的 `kind` 与已装版本、源码版本一致（`need-upstream` 需说明 ref）。
2. 落地文件：`runtime/debug-source-deps.mjs`、所选 IDE 配置里的 `Dep source debug: …` 条目、`.gitignore` 含 `.debug-sources/`。
3. 断点目标文件的 `realpath`，以及建议下断点的函数/行（读源码定位，不抄历史行号）。
4. 加载验证：用配置里同样的 `--import` 与 `DEBUG_SOURCE_PKGS` 启动，确认依赖从 `src/*.ts` 加载而非 `lib/*.js`；做不到（如需 IDE 交互）要明说，不得声称已验证。
5. `git status` 除调试文件外无多余改动；用过 `--link` 的要 `--restore`，不得留下 `package.json`/lockfile 变更。
6. 版本对不上、包无 repository、私有仓库无权限时停下并报告，不得改用默认分支或别的方案。


## 多子工程批量（“所有示例一次搞定”）

```bash
node $S/prepare-all.mjs [--root <根>] [--projects "examples/*"] [--packages "@scope/*,pkg"] [--clone "pkg"] [--no-install] [--jobs 4]
```

对 root 下每个子工程：缺 `node_modules` 自动 install → 对匹配 `packages` 的依赖判定形态（`shipped-src` 装完即有源码）→ 仅 `need-upstream` 且匹配 `clone` 的包克隆，全局按 name@version 去重到 `<root>/.debug-sources/`。默认只判定不克隆（防止误克隆 typescript 这类巨仓）。可把参数固化到 `<root>/.dsh/ts-dep-debug.json`：`{"projects":["examples/*"],"packages":["@scope/*"],"clone":["cordis"]}`，之后零参数运行。不改 IDE 配置。收尾汇报：工程数、形态合计、克隆清单、失败项（逐项给出原因）。

## 钩子（手工用法）

必须在启动命令里 `--import`（静态 import 在模块体内追不回来，会出 lib/src 双实例）：

```bash
DEBUG_SOURCE_PKGS='@scope/*,pkg' DEBUG_SOURCE_KEEP='@scope/self-spawn' node --import tsx/esm --import ./runtime/debug-source-deps.mjs src/index.ts
```
`DEBUG_SOURCE_PKGS` 必填（包名 / `@scope/*` / `*`，不设则不改任何东西）；`DEBUG_SOURCE_KEEP` 排除自 spawn、原生 addon、依赖 monorepo tsconfig 的包；`DEBUG_SOURCE_ENTRY` 改根入口（默认 `src/index.ts`）。只对 ESM import 生效，`require()` 仍走 `lib/`；工程需有 `typescript`。

## IDE 要点（脚本已生成，手改时注意）

- `--import` 放 `runtimeArgs`（VS Code/Zed）；OpenIDEA 的 `args` 是完整命令行，且 `params.nodeOptions` 要重复同一个 `--import`，`debug-adapter = "js-debug"` 必须有。
- `skipFiles` 只留 `<node_internals>/**`；`resolveSourceMapLocations` 不要排除 node_modules。
- OpenIDEA：Settings › Debugger 关闭 **Do not step into library scripts**（或 `.openidea/settings.toml` 写 `[debugger] skipLibraryCode = false`）。
- Zed 需 `adapter: "JavaScript"` 与 `label`；工作区用 `$ZED_WORKTREE_ROOT`。

## 下断点

1. 取**真实路径**（pnpm 的 `node_modules/x` 是链接，链接路径上的断点不绑定）：`node -p "require('fs').realpathSync('node_modules/<pkg>/src/index.ts')"`（全平台通用）。
2. 在该文件**可执行行**下断点（空行/注释无效；行号随版本变）。
3. 启动调试；栈路径应是 `…/<pkg>/src/index.ts` 而非 `lib/index.js`。Cordis 等代理会让 Smart Step Into 先进代理层，直接在实现内下断点。

## 排查

| 现象 | 检查 |
|---|---|
| 调试器不启动 | 项目是否 Trust |
| 断点空心/不命中 | 真实路径、可执行行；命令是否带 `--import` 且设了 `DEBUG_SOURCE_PKGS` |
| 栈里仍是 `lib/` | 钩子没生效：加载顺序、是否 ESM、包内有无 `src/index.ts`、是否在 KEEP、是否 `require()` |
| 单步越过依赖 | IDE 的 skip library / `skipFiles` |
| `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` | 直接 import 了 `.ts` 而钩子没生效，恢复包根导入 |
| 加钩子后子进程起不来 | 该包加入 `--keep` |
| 克隆找不到 tag | `git ls-remote --tags <repo>` 查命名，手工 checkout |
| 类型 any / 找不到声明 | 重启 TS Server；先 install 再重启调试 |
| Windows 克隆报路径过长 | 脚本已带 `core.longpaths=true`；另需系统启用长路径或缩短 `--out` |

## dsh-lab 本工程特别说明

- 已有自带钩子 `runtime/debug-source-deps.mjs`（只处理 `@deepseek-ai/*`，`KEEP_BUILT` 写死），以及 `.openidea/run.toml`、`.zed/debug.json`（**生成物，勿手改**，由 `.zed/scripts/sync-zed-debug.mjs` 生成）、`.vscode/launch.json` 中的 D09 配置。详见 `docs/debugging.md`。
- 因此在本工程：**不要对 `@deepseek-ai/*` 再跑 `setup-dep-debug.mjs`**（会往 `.zed/debug.json` 追加会被下次生成覆盖的条目）；这类包按 `docs/debugging.md` 给目标示例挂 `--import ../../runtime/debug-source-deps.mjs`，并在 `SOURCE_REDIRECT` 里登记。
- 本技能在这里的用途：**非 `@deepseek-ai` 的依赖**（如 `cordis` 等无 src 的包）判定形态、按版本取上游源码（本工程已把 `cordis`/`deepseek-harness` 钉在 `sources/`，先看那里）；以及用 `fetch-dep-source.mjs` 校验某包是否自带 src。
- 每个示例是独立安装域（`examples/<名>/`），`--cwd` 必须指向具体示例目录，不是仓库根。
- 若确需对本工程跑 `setup-dep-debug.mjs`：已存在的 `runtime/debug-source-deps.mjs` 不会被覆盖。
- **批量**：本工程已配好 `.dsh/ts-dep-debug.json`（`examples/*`、`@deepseek-ai/*`+`cordis*`）。用户说“把所有示例的依赖源码都准备好”时，直接在仓库根运行 `node .dsh/skills/ts-dep-source-debug/scripts/prepare-all.mjs`，**无需逐个示例走 setup**，然后按汇报格式回复。
