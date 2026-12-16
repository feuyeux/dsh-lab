# 怎么让 AI 用 `ts-dep-source-debug` 完成依赖源码下载 + 断点调试

技能：[`.dsh/skills/ts-dep-source-debug/`](../.dsh/skills/ts-dep-source-debug/SKILL.md)。它会按名字和描述进入 Agent 的技能目录，**提到关键词或点名技能**即可触发；点名最稳。

## 1. 先确认技能能被 AI 看到

| 场景 | 做法 |
|---|---|
| 在本仓（iota-ts）里对话 | 已就绪（`.dsh/skills/` 随仓入库，改完热加载） |
| 在**别的工程**里对话 | 把整个目录拷到该工程的 `.dsh/skills/ts-dep-source-debug/`（随工程入库），或放到用户级技能目录（所有工程可用） |

## 2. 直接复制的提示词

### 通用模板（推荐）

```text
使用 ts-dep-source-debug 技能，让当前工程能在依赖包源码里断点调试。
目标包：<包名，可多个；不确定就写“你根据我要调的调用链判断”>
调试入口：<如 src/index.ts；不确定就让你从 package.json 推断>
IDE：<VS Code / Zed / OpenIDEA / 全部>
要求：
1. 先 --dry-run 给我看计划，我确认后再执行；
2. 自动完成依赖安装、源码下载（版本必须与已安装版本对齐）、钩子与 IDE 配置生成；
3. 完成后真实验证（见下方“验收”），再告诉我选哪个调试配置、断点该下在哪个真实路径的哪个文件；
4. 不要提交 package.json / lockfile 的临时改动。
```

### 已知包名 + 想直接干

```text
用 ts-dep-source-debug 技能，对当前工程的 @scope/foo 做依赖源码断点调试：
入口 src/index.ts，IDE 用 VS Code。直接执行，做完告诉我断点下在哪。
```

### 只知道“想看某个函数里发生了什么”

```text
我想在 <某个第三方库>.<某个方法> 里下断点看它的运行过程。
请用 ts-dep-source-debug 技能：先判断它属于哪个依赖包、已装版本，
取到对应版本源码，找到该方法在源码里的真实路径和行号，配好调试配置。
```

### 需要让运行时真跑上游源码（包不带 src）

```text
用 ts-dep-source-debug 技能处理 <pkg>：它没有随包 src，请克隆对应版本上游源码并用 --link 指过去；
需要构建的话告诉我构建命令再执行；调试结束后用 --restore 还原，确保 package.json 和 lockfile 无残留改动。
```

### 排查型

```text
我在依赖包里下了断点但不命中。请用 ts-dep-source-debug 技能的排查表逐项检查：
真实路径、--import 是否生效、DEBUG_SOURCE_PKGS、是否被 KEEP、是否 require()，
定位原因并修复，不要换方案。
```

## 3. 验收：怎样确保 AI 真的做完了

不要接受“已配置好”这种结论。要求 AI 给出以下**可核对的证据**（写进提示词即可）：

1. **每个目标包的形态**：`kind` 是 `shipped-src` / `sourcemap` / `need-upstream`，以及已安装版本与源码版本一致。
2. **文件落地**：`runtime/debug-source-deps.mjs` 存在；对应 IDE 配置里有 `Dep source debug: …` 条目；`.debug-sources/` 已在 `.gitignore`。
3. **真实路径**：断点要下的文件的 `realpath`（不是 `node_modules/...` 链接路径）。
4. **加载验证**：用调试配置里相同的命令行启动，确认依赖是从 `src/*.ts` 加载而非 `lib/*.js`（例如在命令前加 `DEBUG_SOURCE_PKGS` 后运行，打印 `import.meta.resolve` 或看启动栈）。
5. **工作区干净**：`git status` 里除调试配置、`runtime/` 外没有多余改动（尤其 `package.json`、lockfile）。

可直接追加到提示词末尾：

```text
完成后按此清单逐项给证据：包形态与版本对齐、落地文件列表、断点真实路径、
依赖确实从 src 加载的验证输出、git status。缺任何一项视为未完成。
```

## 4. 常用约束（按需追加）

- “**不要**擅自 build / 改 `package.json`，需要时先问我。”
- “只改调试相关文件，写域限定在 `.vscode/ .zed/ .openidea/ runtime/ .debug-sources/ .gitignore`。”
- “用 Node 启动调试，Bun 不支持钩子。”
- “版本对不上就停下来告诉我，不要用默认分支顶替。”

## 5. AI 做不到、需要你动手的部分

- 在 IDE 里点击启动调试、观察是否命中（AI 无法操作 IDE 界面）。
- OpenIDEA 的 **Do not step into library scripts** 全局开关（也可让 AI 写 `.openidea/settings.toml`）。
- 项目 **Trust**。
- 私有包/内网仓库的克隆凭据（脚本禁用了交互式认证提示，凭据需提前配置好）。

更多脚本参数与排查表见 [SKILL.md](../.dsh/skills/ts-dep-source-debug/SKILL.md)。

## 一句话准备全部示例（dsh-lab）

不需要每个示例各走一遍。本工程已配好 `.dsh/ts-dep-debug.json`，在仓库根对 AI 说：

```text
用 ts-dep-source-debug 技能，把所有示例的依赖源码都准备好（批量模式），完成后汇报形态合计、克隆清单和失败项。
```

AI 会运行 `node .dsh/skills/ts-dep-source-debug/scripts/prepare-all.mjs`：缺依赖的示例自动 `pnpm install`（`@deepseek-ai/*` 随包带 `src`，装完即有源码）；`cordis` 这类不带源码的按已装版本 tag 克隆一份到 `.debug-sources/`（全局去重，已 `.gitignore`）。要调试某个示例时再对它单独走 `setup-dep-debug.mjs`，或按 `docs/debugging.md` 的配置直接启动。

## 在 dsh-lab 里使用的注意事项

- 已有自带钩子 `runtime/debug-source-deps.mjs`（只处理 `@deepseek-ai/*`，`KEEP_BUILT` 写死），以及 `.openidea/run.toml`、`.zed/debug.json`（**生成物，勿手改**，由 `.zed/scripts/sync-zed-debug.mjs` 生成）、`.vscode/launch.json` 中的 D09 配置。详见 `docs/debugging.md`。
- 因此在本工程：**不要对 `@deepseek-ai/*` 再跑 `setup-dep-debug.mjs`**（会往 `.zed/debug.json` 追加会被下次生成覆盖的条目）；这类包按 `docs/debugging.md` 给目标示例挂 `--import ../../runtime/debug-source-deps.mjs`，并在 `SOURCE_REDIRECT` 里登记。
- 本技能在这里的用途：**非 `@deepseek-ai` 的依赖**（如 `cordis` 等无 src 的包）判定形态、按版本取上游源码（本工程已把 `cordis`/`deepseek-harness` 钉在 `sources/`，先看那里）；以及用 `fetch-dep-source.mjs` 校验某包是否自带 src。
- 每个示例是独立安装域（`examples/<名>/`），`--cwd` 必须指向具体示例目录，不是仓库根。
- 若确需对本工程跑 `setup-dep-debug.mjs`：已存在的 `runtime/debug-source-deps.mjs` 不会被覆盖。
