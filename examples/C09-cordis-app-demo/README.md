# C09 · 用 cordis 写一个小应用

本篇写一个能跑的完整小应用：一个任务队列服务（provider）+ 一个 worker（消费者）+ 一个审计（事件订阅者）+ 一个心跳（定时器）。四个角色不互相 import，全部经 `cordis.yml` 装配，卸载时 effect 自动回收。

> **先跑起来**
>
> ```bash
> cd examples/C09-cordis-app-demo
> pnpm install
> pnpm start          # 打印 S1–S4 四段 + 五个插件的最终状态
> ```
>
> **学完你能** —— 把 C01–C08 学到的机制（Service / inject / effect / 事件 / timer）组装成一个自己的 cordis 应用，并知道每个角色该写在哪、怎么互相找到。
> **前置** —— C01（seam 与四个角色）、C02（fiber 六态）；全程离线，不需要 key。

![C09 · 文件关系：一份清单 + 四个角色，谁 import 谁、谁靠 inject 找到谁](diagrams/app-code-map.svg)

读图指引：先看左列——`cordis.yml` 把六行交给 `@cordisjs/include`，每行变成一个 Spec，`src/seam.ts` 只放契约；再看中列——`queue.ts` 实现契约、`worker.ts` 靠 inject 拿服务、`audit.ts` 只订阅事件；最后看右列——`timer` 是外部包，`index.test.ts` 走另一条入口。四个插件文件之间只有 `queue.ts → seam.ts` 一条值导入；runner 与测试反过来 import 插件模块读探针（各盒子的 tag 里写了）。

交互版：[app-code-map.html](diagrams/app-code-map.html) · IR 源：[app-code-map.architecture.json](diagrams/app-code-map.architecture.json)

## 1 机制：一个应用就是「一份清单 + 四个角色」

**装配**——`cordis.yml` 六行，谁也不 import 谁：

```yaml
- id: timer
  name: '@cordisjs/timer'          # 基础设施：提供 std:timer 服务
- id: queue
  name: ./src/plugins/queue.ts     # provider：实现 queue 服务
- id: worker
  name: ./src/plugins/worker.ts    # 消费者（服务型）：inject queue
- id: audit
  name: ./src/plugins/audit.ts     # 消费者（事件型）：只订阅事件
- id: heartbeat
  name: ./src/plugins/heartbeat.ts # 定时器：inject std:timer
- id: runner
  name: ./src/index.ts             # 场景驱动
```

**机制**——每个角色各用一条 C 系机制，各文件不到 60 行：

| 角色 | 用到的机制 | 讲解篇 |
|:--|:--|:--|
| queue（provider） | `Service` 构造即注册、`ctx.effect` 可逆状态、`ctx.emit` 广播事实 | [C01](../C01-cordis-seam-demo/README.md) |
| worker（消费者） | `inject = ['queue']`、`ctx.on` 监听即 effect | [C01](../C01-cordis-seam-demo/README.md) |
| audit（事件订阅者） | 只 `ctx.on`，不 inject 业务服务 | [C01](../C01-cordis-seam-demo/README.md) §6 |
| heartbeat | `ctx.interval`（timer mixin 到 ctx 上，也是 effect） | [C02](../C02-cordis-fiber-demo/README.md) ④ |
| runner | `include.settle()` 等整棵树、`spec.update({ disabled: true })` 运行时开关 | [C05](../C05-cordis-loader-demo/README.md) |

![C09 · 装配原理：六行 → 六个 Fiber，按 inject 分两波激活](diagrams/app-assembly.svg)

读图指引：两个框就是两波激活——第 1 波没有 inject（`timer` / `queue` / `audit` 建好 Fiber 就直接 ACTIVE）；第 2 波各等一个服务（`worker` 等 `queue`、`heartbeat` 等 `std:timer`、`runner` 等 `include.settle()`），三根竖箭头就是「等」的关系。波次是依赖就绪顺序，不是 yml 行号顺序。

交互版：[app-assembly.html](diagrams/app-assembly.html) · IR 源：[app-assembly.architecture.json](diagrams/app-assembly.architecture.json)

## 2 场景①：入队即处理（emit 是同步的）

**装配**——上面六行。

**驱动**——runner 调 `ctx.queue.enqueue('hello')`（[src/index.ts](src/index.ts)）。

**实测**：

```text
=== S1 入队即处理：worker 与 audit 各自订阅同一件事 ===
入队：id=t1
处理后：state=done result=HELLO
audit 记录：enqueued t1 | finished t1 done
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 2–5 行）

**机制**——`enqueue` 里 `ctx.emit('queue/enqueued', …)` 是同步派发（C03 §3）：emit 返回时，worker 的监听器已经执行完、`settle` 已经广播了 `queue/finished`、audit 已经记了两条。整条链在同一拍内完成，没有异步等待。

## 3 场景②：失败路径（事件不吞异常）

**装配**——不变。

**驱动**——入队一条 `fail:数据库连不上`，worker 的 `process()` 对 `fail:` 前缀抛错。

**实测**：

```text
=== S2 失败路径：worker 抛错不影响 provider ===
处理后：state=failed result=任务失败：数据库连不上
队列仍然可用：已完成 2 条，其中失败 1 条
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 7–9 行）

**机制**——worker 的监听器里 `try / catch` 包住 `process()`：抛错被就地转成 `settle(task, 'failed', message)`。emit 不接异常（C03 §3），所以 worker 必须自己接住，否则整条链崩掉。队列本身不受影响：下一条照常入队并处理。

## 4 场景③：定时器随插件卸载回收

**装配**——heartbeat 行。

**驱动**——**按次数**等到第 3 次心跳（不是睡固定毫秒再数，快慢机器输出才一致），`entry.dispose()` 卸掉 heartbeat 行，再等 90ms。

**实测**：

```text
=== S3 定时器是可逆副作用：卸载后不再跳 ===
卸载前心跳次数：3（本场景开始后累计）
卸载后心跳次数：3 → 3（再等 90ms 没有增加 = 定时器已回收）
心跳是否停止：true
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 11–14 行）

**机制**——`ctx.interval()` 内部包在 `ctx.effect` 里（`@cordisjs/timer` 的 `interval` 实现）：fiber 卸载时 effect 的清理函数自动执行、`clearInterval` 被调。「注册是可逆副作用」从一行日志（C01）到一个定时器，是同一条规则。

![C09 · 运行原理：入队链路是同步的，定时器随行卸载一起回收](diagrams/app-flow.svg)

读图指引：上框是 S1 的完整一拍——`enqueue` → `queue/enqueued` → `worker` → `settle()` → `queue/finished` → `audit`，所有箭头都在同一个调用栈里；下框是 S3 的回收链——`entry.dispose()` → `Fiber = DISPOSED` → effect 清理 → 心跳计数不再增长。两张「原理」图的分工：app-assembly 讲**谁先激活**，这张讲**一拍之内发生了什么、卸载时拆掉了什么**。

交互版：[app-flow.html](diagrams/app-flow.html) · IR 源：[app-flow.architecture.json](diagrams/app-flow.architecture.json)

## 5 场景④：树的最终状态

**装配**——不变。

**驱动**——按 id 逐个 `include.resolve(id)`，读 Spec 的 innerFiber 状态；只列清单里的行。

**实测**：

```text
=== S4 树的最终状态：清单六个行各就各位 ===
  timer        state=ACTIVE
  queue        state=ACTIVE
  worker       state=ACTIVE
  audit        state=ACTIVE
  heartbeat    state=（无）
  runner       state=ACTIVE
任务表：3 条（worker 已处理 3 条）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 16–23 行）

**机制**——`FiberState` 是 const enum：`PENDING=0 / LOADING=1 / ACTIVE=2 / FAILED=3 / DISPOSED=4 / UNLOADING=5 / UPDATING=6`（C02 §1）。S3 把 heartbeat 行设为 `disabled: true` 后，Spec 停掉 inner Fiber，读出来是 `（无）`；其余五行都在 `ACTIVE`。**只列清单里的六个行**：CLI 自己的 bootstrap include 行不在这个清单里，列进来输出就无法跨机器、跨运行时比对（C05 §2 讲了这层 include 的来源）。

## 6 运行

```bash
cd examples/C09-cordis-app-demo
pnpm install
pnpm start               # cordis CLI：S1–S4 四段 + 树状态，末行「演示结束」
pnpm run start:bun       # Bun：输出逐行一致
pnpm run typecheck       # tsc --noEmit
pnpm test                # 6 条断言（node:test）
pnpm run test:bun        # bun test：同一组断言
```

（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)，两份逐行一致——心跳按次数等、不数耗时毫秒（见场景③），跨机器看到的是同一份文本；在仓库根目录跑 `pnpm run check:outputs C09-cordis-app-demo` 可当场复核。）

## 7 文件与验证

```text
C09-cordis-app-demo/
├── package.json              # cordis + timer + spec + include 依赖
├── pnpm-workspace.yaml       # allowBuilds 与 minimumReleaseAge
├── tsconfig.json             # strict / noEmit / nodenext
├── cordis.yml                # 唯一装配入口：六行、四个角色
├── src/
│   ├── seam.ts               # 词汇表：Task 类型 + QueueService 契约 + declare module
│   ├── index.ts              # runner：四个场景 + 树状态遍历
│   ├── index.test.ts         # 6 条断言：入队即处理、inject 声明、事件一致、effect 回收
│   └── plugins/
│       ├── queue.ts          # provider：MemoryQueue + apply 入口
│       ├── worker.ts         # 消费者：inject queue + 事件处理
│       ├── audit.ts          # 事件订阅者：只 ctx.on，不 inject
│       └── heartbeat.ts      # 定时器：ctx.interval，卸载即回收
├── diagrams/                 # 三张图：文件关系 / 装配波次 / 运行链路（各含 SVG / HTML / IR）
└── runtime/
    ├── out-node.txt          # Node 全量输出
    └── out-bun.txt           # Bun 全量输出
```

**改坏看变红**：把 worker 的 `inject` 里 `'queue'` 删掉 → 第 1 条红（读 `ctx.queue` 报 without inject）；把 queue 的 `emit('queue/enqueued')` 注释掉 → 第 3 条红（audit 记录为空）。

**三个踩坑实录**：

- **Spec 不认裸类导出**：`export class MemoryQueue` 不会被 Spec 当插件实例化——它要 `apply(ctx)` 函数。包一层 `export function apply(ctx) { new MemoryQueue(ctx) }` 才激活。
- **Service 被代理后 `#` 私有字段读不到**：`ctx.queue.list()` 报 `Cannot read private member`。cordis 的 Service 实例经 Proxy 包装，`#` 私有字段在代理上访问不到——用 `protected` 或闭包。
- **`ctx.use()` 是异步应用**：`use` 返回时 `apply` 还没被调用（微任务里才跑）。测试里挂载后要等一拍再断言。

## 8 本篇不覆盖

- **Spec 配置树的完整语义**（`group` / 配置层 `inject` / `disabled` / 运行时 patch）：[C05 篇](../C05-cordis-loader-demo/README.md)。
- **HMR 原位替换**（不重启换实现）：[C06 篇](../C06-cordis-hmr-demo/README.md)。
- **Context 派生**（extend / intercept / mixin / accessor）：[C07 篇](../C07-cordis-context-derive-demo/README.md)。
- **五种事件派发模式的完整对照**（waterfall / parallel / serial / bail）：[C03 篇](../C03-cordis-events-demo/README.md)。
- **isolate / 多 realm**（同名服务多实现共存）：[C04 篇](../C04-cordis-isolate-demo/README.md)。
- dsh 侧的完整应用（boot / 工具管线 / agent 循环）：[D01 篇](../D01-dsh-boot-demo/README.md)。

## 9 小结

一个 cordis 应用就是**一份清单 + 一组互不 import 的角色**：词汇表（`src/seam.ts`）只写类型与事件名；provider 继承 Service、构造即注册，动作里 `emit` 事实、不判断有没有人听；消费者要能力就 `inject`、只要事实就 `ctx.on`；runner 只读探针、只做场景驱动，等树用 `include.settle()`。

上一篇：[C08 · include 与 patches：两个清单文件，父清单覆盖子清单](../C08-cordis-include-patches-demo/README.md) ｜ 下一篇：[D01 · dsh 的 boot() 装配示例](../D01-dsh-boot-demo/README.md)
