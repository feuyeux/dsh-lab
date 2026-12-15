# 示例序号登记表（INDEX）

本表是**编号的唯一登记处**：目录名带 `C01` / `D01` 前缀，编号只增不改、不复用；
新增示例先在这里占号，再改目录与根 README。阅读顺序与主题见根 README 的「示例索引」。

- `C` = cordis 运行时（内核 + built-in 插件系），`C01`…`C09`
- `D` = dsh 产品面（官方能力包 + 宿主面），`D01`…`D20`
- 🔑 = 真实模型调用路径需要 `LLM_API_KEY`；机制路径不受影响。

## 1. 现行编号

### Cordis（9）

| 编号 | 目录 | 主题 | 主要技术点 |
|:--|:--|:--|:--|
| C01 | [C01-cordis-seam-demo](examples/C01-cordis-seam-demo/README.md) | seam：四种接缝 | `Service` / `inject` / `provide` / `ctx.effect` |
| C02 | [C02-cordis-fiber-demo](examples/C02-cordis-fiber-demo/README.md) | fiber：插件的一生 | 六态状态机、PENDING、FAILED 回收 |
| C03 | [C03-cordis-events-demo](examples/C03-cordis-events-demo/README.md) | 事件：五种派发 | `emit`/`parallel`/`serial`/`bail`/`waterfall`、`internal/dispatch` |
| C04 | [C04-cordis-isolate-demo](examples/C04-cordis-isolate-demo/README.md) | isolate：两个世界 | 命名 realm、同名服务多实现、事件可见性 |
| C05 | [C05-cordis-loader-demo](examples/C05-cordis-loader-demo/README.md) | spec：配置行到 Fiber | `group`、配置层 `inject`、`disabled`、运行时 update |
| C06 | [C06-cordis-hmr-demo](examples/C06-cordis-hmr-demo/README.md) | HMR：原位替换 | `registry.replace`、epoch 级联、aborted 回滚 |
| C07 | [C07-cordis-context-derive-demo](examples/C07-cordis-context-derive-demo/README.md) | Context 派生与程序化装配 | `extend`/`intercept`/`mixin`/`accessor`、`ctx.use` 四种插件形态 |
| C08 | [C08-cordis-include-patches-demo](examples/C08-cordis-include-patches-demo/README.md) | include 与 patches：两个清单文件 | 复合 id、写回落点、`applyPatches` 三条语义、`!!js`、子文件被删的降级 |
| C09 | [C09-cordis-app-demo](examples/C09-cordis-app-demo/README.md) | 用 cordis 写一个小应用 | Service / inject / effect / 事件 / timer 组装成完整应用，6 条断言 |

### DeepSeek Harness（20）

| 编号 | 目录 | 主题 | 主要技术点 |
|:--|:--|:--|:--|
| D01 | [D01-dsh-boot-demo](examples/D01-dsh-boot-demo/README.md) | boot() 声明式装配 | patch/overlay、fail-loud、服务驱动激活 |
| D02 | [D02-dsh-tool-pipeline-demo](examples/D02-dsh-tool-pipeline-demo/README.md) | 工具管线 | 注册、可见性、执行前后策略、三个工具事件、`presentation`/`toolOrder` |
| D03 | [D03-dsh-context-demo](examples/D03-dsh-context-demo/README.md) | 上下文经济学 | `section`/`variable`/`assemble`、计量、裁剪、溢写 |
| D04 | [D04-dsh-llm-adapter-demo](examples/D04-dsh-llm-adapter-demo/README.md) 🔑 | 模型接入层 | `LlmAdapter`、`llm/stream` waterfall、凭据缝 |
| D05 | [D05-dsh-agent-loop-demo](examples/D05-dsh-agent-loop-demo/README.md) | Agent 循环干预 | turn/step、steer、inbox、取消、五个 `agent/*` 事件 |
| D06 | [D06-dsh-session-demo](examples/D06-dsh-session-demo/README.md) | 会话日志 | append-only、JSONL、projection、恢复、v0→v4 迁移链、telemetry 后端 |
| D07 | [D07-dsh-trajectory-probe-demo](examples/D07-dsh-trajectory-probe-demo/README.md) | Trajectory 探针 | 事件流折叠 turn 大纲 |
| D08 | [D08-dsh-hitl-demo](examples/D08-dsh-hitl-demo/README.md) | 人机协作 | 审批、提问、命令、todo |
| D09 | [D09-dsh-sandbox-demo](examples/D09-dsh-sandbox-demo/README.md) | 执行边界 | 沙箱、观察策略、权限预设、持久终端、平台实现差异 |
| D10 | [D10-dsh-subagent-demo](examples/D10-dsh-subagent-demo/README.md) | 委派 | spawn/fork、归属、深度预算、四个外部 driver 的能力探测 |
| D11 | [D11-dsh-jobs-demo](examples/D11-dsh-jobs-demo/README.md) | 长期运行 | jobs、goal、PTC、workflow、deliverables 与 workspace 归属 |
| D12 | [D12-dsh-skills-mcp-demo](examples/D12-dsh-skills-mcp-demo/README.md) | 外部能力 | skill、工作区指令、MCP、web、hooks、extensions、plugin-inventory、ACP 握手 |
| D13 | [D13-dsh-storage-demo](examples/D13-dsh-storage-demo/README.md) | 结构化状态四归属 | 存储域、附件、凭据、引用 |
| D14 | [D14-dsh-guardrail-demo](examples/D14-dsh-guardrail-demo/README.md) | 自写安全护栏 | 四种决定、guard 组的 timeout / repeat-reminder 策略 |
| D15 | [D15-dsh-chat-demo](examples/D15-dsh-chat-demo/README.md) 🔑 | 完整交互式终端 | 89 行装配、REPL、sessions/traj/info、五个稀疏包场景 |
| D16 | [D16-dsh-perf-metrics-demo](examples/D16-dsh-perf-metrics-demo/README.md) 🔑 | 流式性能与 token | TTFT/TPOT/ITL、session-stats、otel 与 stats 对账 |
| D17 | [D17-dsh-scope-demo](examples/D17-dsh-scope-demo/README.md) | scope 两级隔离 | `createScope`/`scopeTarget`/`ScopedLayers` |
| D18 | [D18-dsh-web-host-demo](examples/D18-dsh-web-host-demo/README.md) | 宿主与网关面 | `host-webserver`、`api-gateway`、`typert` |
| D19 | [D19-dsh-settings-demo](examples/D19-dsh-settings-demo/README.md) | 配置命名空间 | `dsh-settings`、schemastery、热重载 |
| D20 | [D20-dsh-reliability-demo](examples/D20-dsh-reliability-demo/README.md) | 三条可靠性策略 | `llm-retry`、工具超时、三种压缩 provider |

## 2. 旧编号对照

改名前的 22 个示例（`01`…`22`）按下表读；只用于历史提交、旧截图与外部引用。

| 旧 | 新 | 旧 | 新 |
|:--|:--|:--|:--|
| 01 | C01 | 12 | D06 |
| 02 | C02 | 13 | D07 |
| 03 | C03 | 14 | D08 |
| 04 | C04 | 15 | D09 |
| 05 | C05 | 16 | D10 |
| 06 | C06 | 17 | D11 |
| 07 | D01 | 18 | D12 |
| 08 | D02 | 19 | D13 |
| 09 | D03 | 20 | D14 |
| 10 | D04 | 21 | D15 |
| 11 | D05 | 22 | D16 |

`23`…`28`（TODO.P0 的计划号）并入现行编号：
`23 → D17`、`24 → D18`、`25 → D19`、`26 → C07`、`27 → C08`、`28 → D20`。
