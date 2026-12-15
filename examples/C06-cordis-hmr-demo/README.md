# C06 · Cordis 的 HMR 示例

改一行插件代码，**进程不重启、Fiber 身份（`uid`）不变、配置不丢、无关插件也不重新运行**——这就是 Cordis HMR（Hot Module Replacement）的原位替换。

> **「原位」限定的是替换发生的位置**：换的是 Fiber 背后的 `runtime`，Fiber 本身原位不动（不 `dispose + init`），与「拆了重建一个 Fiber」相对。

本示例用「**在线修改定价插件 `pricing.ts`（`9折 → 8折 → 写坏兜底 → 7折`）**」一个故事演示全部机制：Node 侧走 `@cordisjs/hmr` 的 `reconcile` 事务，Bun 侧走底层的 `ctx.registry.replace()` 同一条缝；**每次改写前后都会把文件内容打成 `-` / `+` 对照**（读的是磁盘上的真实字节，不是程序手里的字符串），演示结束自动把文件恢复原状（Node ≥22.18 / Bun ≥1.4.4）。

> **先跑起来**
>
> ```bash
> cd examples/C06-cordis-hmr-demo
> pnpm install
> pnpm start          # 依次演示：基线 → 原位替换 → 写坏兜底 → host-module 跳过
> pnpm run start:bun  # Bun 侧走 core registry.replace 缝
> ```
>
> **学完你能** —— 说清 HMR 为什么能「换代码不换 Fiber 身份」，以及写坏导出时如何兜底而不搞挂线上服务。
> **前置** —— [C02 篇](../C02-cordis-fiber-demo/README.md)（Fiber 与 epoch）、[C05 篇](../C05-cordis-loader-demo/README.md)（Spec 挂载）；全程离线，不需要 key。

> **引用口径**：本篇源码摘录与行号对应本仓上游快照 `sources/cordis` v4.0.0-rc.15（`packages/core/src` 与 `packages/hmr/src`），与示例锁定版本 `cordis 4.0.0-rc.15` / `@cordisjs/hmr 2.0.0-rc.1` 一致。注：HMR 服务键在 rc.14 为 `std:hmr`。

![C06 · cordis hmr 示例的代码逻辑：改源文件 → 原位替换 → 依赖级联](diagrams/hmr-code-map.svg)

读图指引：先看左侧 `cordis.yml` 与 `runner` 怎么挂载并改写 `pricing.ts`，再看右侧：`reconcile`（Node）与 `registry.replace`（Bun）最终都落到对 `pricing.ts` 的原位替换，并沿 `pricing → checkout` 触发级联。交互版：[hmr-code-map.html](diagrams/hmr-code-map.html) · IR 源：[hmr-code-map.architecture.json](diagrams/hmr-code-map.architecture.json)

## 1 机制：先校验、再原位换代码、靠 epoch 级联

HMR 解决「改代码不重启」只需三步（「实测」里的 `-` / `+` 对照就是这三步的现场证据）：

1. **先校验后动手**：重新 `import` 新文件并检查导出是否合法（必须有 `apply`）。校验不通过直接放弃并恢复模块缓存，**不动任何正在运行的 Fiber**（`sources/cordis/packages/hmr/src/index.ts:635-643`）。
2. **原位替换而非拆建**：`ctx.registry.replace(oldMod, newMod)` 找出旧模块名下的所有 Fiber，调用 `fiber._replace(newRuntime, newInject)` 把背后的代码换掉并让 `_revision++`（`registry.ts:187-211`、`fiber.ts:422-437`）。Fiber 对象本身不重建，`uid` 与配置不变。注意换入后 Fiber 会以新 runtime **重新执行 `apply`**：`ctx.provide()` 注册出**新的服务实例**——新折扣值由此而来，而不是把值注入仍在跑的旧实例。
3. **依赖方自动刷新**：因为 `pricing` 服务的实现更换了，依赖 `pricing` 的 `checkout` 经 epoch 机制自动重跑；与 `pricing` 无关的 `heartbeat` 纹丝不动。

![HMR 原位替换原理：文件改了，Fiber 不换，只换背后的 runtime](diagrams/hmr-inplace.svg)

读图指引：上下两行是改动前后对照，从左到右四层依次是 磁盘文件 → 模块命名空间 → Fiber 容器 → 下游插件；四条竖直箭头回答「同一层发生了什么」——文件被运行期改写、模块缓存被驱逐、**Fiber 还是同一个（`uid` 不变）**、`checkout` 经 epoch 自动刷新；最下方的 `heartbeat` 无依赖，虚线表示不级联。交互版：[hmr-inplace.html](diagrams/hmr-inplace.html) · IR 源：[hmr-inplace.architecture.json](diagrams/hmr-inplace.architecture.json)

![HMR 换代：缓存驱逐到原位替换（rc.13）](diagrams/hmr-swap.svg)

读图指引：从上往下依次看三个阶段——Stage 1 驱逐并校验导出（失败直接回滚），Stage 2 `registry.replace` 原位换掉 `runtime`，Stage 3 靠 `_revision++` 级联刷新依赖方 Fiber。交互版：[hmr-swap.html](diagrams/hmr-swap.html) · IR 源：[hmr-swap.sequence.json](diagrams/hmr-swap.sequence.json)

## 2 场景①：基线——`Spec` 动态导入的插件可被追踪

**装配**——[cordis.yml](cordis.yml) 挂载三个业务插件：[src/plugins/pricing.ts](src/plugins/pricing.ts)（定价）、[src/plugins/checkout.ts](src/plugins/checkout.ts)（结账，依赖 `pricing`）、[src/plugins/heartbeat.ts](src/plugins/heartbeat.ts)（心跳，无依赖）。`@cordisjs/hmr` 默认禁用，只在 Node 分支启用（它需要 `--expose-internals` 读 Node 内部模块缓存）：

```yaml
- id: pricing
  name: ./src/plugins/pricing.ts
- id: checkout
  name: ./src/plugins/checkout.ts
- id: heartbeat
  name: ./src/plugins/heartbeat.ts
```

**驱动**——[src/index.ts](src/index.ts) 等配置树启动后，记下 `pricing` 的 `Fiber.uid` 作为后续比对基准：

```ts
let currentPricing = await import(pricingUrl.href)
const pricingFiber = row(ctx, 'pricing').innerFiber!
const baseUid = pricingFiber.uid
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 1–6 行）：

```text
   [pricing] 上线，当前折扣 = 9折
   [checkout] apply #1，结账折扣 = 9折
   [heartbeat] apply #1（与 pricing 无关）
C06 · HMR 原位替换（Node · @cordisjs/hmr 事务）

① 基线：pricing uid = 5，当前折扣 = 9折
```

**机制**——由 `Spec` 动态 `import()` 挂载的模块 namespace 就是组件身份；只要拿到这个模块对象，HMR 就能找到它名下的所有 Fiber 并原地替换。这三行启动日志的顺序本身也是要处理的细节：三个 entry 是**并发 apply** 的，谁先打印由调度决定（Node 与 Bun 就不一致），所以插件首次 `apply` 的行先进 `src/seam.ts` 的缓冲，由 `runner` 在 `include.settle()` 之后按 yml 顺序刷出——留档才能逐行比对（[src/seam.ts](src/seam.ts)）。

## 3 场景②：改文件热替换——`uid` 不变，依赖方自动级联

**装配**——沿用场景①，被改的就是 [src/plugins/pricing.ts](src/plugins/pricing.ts) 这个真实文件（14 行，`rate` 在第 6 行）：

```ts
import type { Context } from 'cordis'
import type {} from '../seam.ts'
import { logApply } from '../seam.ts'

export const name = 'pricing'
export const rate = '9折'

let applies = 0

export function apply(ctx: Context) {
  applies += 1
  logApply('pricing', applies, `   [pricing] 上线，当前折扣 = ${rate}`)
  ctx.provide('pricing', { rate })
}
```

**驱动**——调用统一的 `swap()` 辅助函数（Node 走 `hmr.reconcile`，Bun 写新路径后走 `ctx.registry.replace`）。`swap()` 写文件后打印 diff（[src/index.ts](src/index.ts) 的 `printDiff()`）：

```ts
const r2 = await swap(2, origPricing.replaceAll('9折', '8折'))
await waitFor(() => ctx.get('pricing')?.rate === '8折', { what: 'pricing.rate = 8折' })
console.log(`   替换成功：uid 不变 = ${r2.uidSame}，当前折扣 = ${ctx.get('pricing')!.rate}（checkout 已自动刷新，heartbeat 保持 #1）\n`)
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 8–14 行）：

```text
② 把 pricing.ts 从「9折」改成「8折」并热替换：
   改动前后 src/plugins/pricing.ts（14 行 → 14 行，只列有变化的行）：
   -  6 │ export const rate = '9折'
   +  6 │ export const rate = '8折'
   [pricing] 上线，当前折扣 = 8折
   [checkout] apply #2，结账折扣 = 8折
   替换成功：uid 不变 = true，当前折扣 = 8折（checkout 已自动刷新，heartbeat 保持 #1）
```

**机制**——随后 `registry.replace()` 对现有 Fiber 调用 `_replace(target, inject)` 并令 `_revision++`（`sources/cordis/packages/core/src/fiber.ts:422-437`）。Fiber 不拆建，而下游 `checkout` 因所依赖的 `pricing` 实例换新，自动经 epoch 刷新到 `apply #2`；无关的 `heartbeat` 计数停在 `#1`。

## 4 场景③：写坏导出——拒绝替换，旧服务继续兜底

**装配**——故意把 `pricing.ts` 整份写成不合法插件：只有两行 `export const rate = '坏版本'` + `export const apply = 42`（所以这次 diff 是「整份替换」：14 行 → 2 行）。

**驱动**——先用坏内容触发一次 `swap`，验证线上仍是 `8折`；再写回合法的 `7折` 重试：

```ts
const r3 = await swap(3, "export const rate = '坏版本'\nexport const apply = 42\n")
const r4 = await swap(4, origPricing.replaceAll('9折', '7折'))
await waitFor(() => ctx.get('pricing')?.rate === '7折', { what: 'pricing.rate = 7折' })
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 16–56 行，此处只留结论；中间的两次 diff 见落盘文件）：

```text
③ 把 pricing.ts 写成坏导出（apply = 42）再试：
   改动前后 src/plugins/pricing.ts（14 行 → 2 行，只列有变化的行）：
   +  1 │ export const rate = '坏版本'
   +  2 │ export const apply = 42
   替换拦截：ok=false，当前折扣仍 = 8折（旧组件稳跑）
   原因：Error: invalid component at src/plugins/pricing.ts, expect function or object with an "apply" method, received object
   恢复成功：uid 不变 = true，当前折扣 = 7折
```

**机制**——HMR 在 Stage 1 重新 `import` 并校验 `registry.resolve(exports)`（`sources/cordis/packages/hmr/src/index.ts:636-639`），校验不通过时整个更新单元被标记为 `aborted` 并恢复缓存，**尚未触碰任何 Fiber**，所以磁盘上已是坏内容、线上跑的仍是旧代码。报错里的模块路径在打印前统一成了正斜杠（`posixPath()`），所以 Windows / macOS / Linux 的留档逐字一致。

## 5 场景④：静态主入口边界——`host-module` 直接跳过

**装配**——[src/host.ts](src/host.ts) 在启动阶段**静态 `import`** 了 [src/host-marker.ts](src/host-marker.ts)。`host-marker.ts` 只导出一个常量 `hostMarker = 'v1'`，没有任何组件消费它——把 `'v1'` 改写成 `'v2'` 只是制造一次「文件被改」事件。

**驱动**——Node 下先取进程内的 `hostMarker`，把文件改写成 `'v2'`（同样打印 `-` / `+` 对照）后调用 `hmr.reconcile()`（报告 skipped），随后立即还原文件，再对比进程内的值：

```ts
const { hostMarker } = await import(new URL('./host-marker.ts', import.meta.url).href)
console.log(`   改动前：进程内 hostMarker = ${hostMarker}（主入口静态 import，启动时求值一次）`)
const beforeMarker = await readIfExists(markerUrl)
await writeFile(markerFile, origMarker.replace("'v1'", "'v2'"))
printDiff('改动前后', relPath(markerUrl), beforeMarker, await readIfExists(markerUrl))
const r5 = await hmr.reconcile(() => [markerFile])
await writeFile(markerFile, origMarker)
printDiff('还原前后', relPath(markerUrl), origMarker.replace("'v1'", "'v2'"), await readIfExists(markerUrl))
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 58–67 行）：

```text
④ 静态主入口依赖边界（src/host.ts 静态 import 的 host-marker.ts）：
   改动前：进程内 hostMarker = v1（主入口静态 import，启动时求值一次）
   改动前后 src/host-marker.ts（8 行 → 8 行，只列有变化的行）：
   -  8 │ export const hostMarker = 'v1'
   +  8 │ export const hostMarker = 'v2'
   skipped = host-module(1个模块)，settled = 0，当前折扣仍 = 7折
   改动后：磁盘文件一度写成 v2，进程内 hostMarker 仍 = v1（静态模块无法重新求值，重启才生效）
```

**机制**——进程主入口静态引用的模块在进程生命周期内无法重新求值，HMR 把它们划入 `hostModules` 集合，遇到改动直接记为 `SkipReason.HostModule`（`sources/cordis/packages/hmr/src/index.ts:542-543`），提示宿主必须重启进程才会生效。

## 6 运行

```bash
cd examples/C06-cordis-hmr-demo
pnpm install
pnpm start             # Node（--expose-internals src/host.ts）：完整 @cordisjs/hmr 事务
pnpm run start:bun     # Bun（src/host.ts）：走 core registry.replace 缝
pnpm run test          # 运行 3 条断言（src/index.test.ts）
pnpm run typecheck     # tsc --noEmit 类型校验
```

`finally` 与 `process.on('exit')` 会保证运行结束后 `pricing.ts` 恢复为 `9折`、`host-marker.ts` 恢复为 `v1`，不留临时文件。完整输出见 [runtime/out-node.txt](runtime/out-node.txt)（72 行）与 [runtime/out-bun.txt](runtime/out-bun.txt)（57 行）。

两份**有意不同**，差异点逐条如下：

| 位置 | Node（`@cordisjs/hmr` 事务） | Bun（`registry.replace` 缝） |
|:--|:--|:--|
| 标题行 | `Node · @cordisjs/hmr 事务` | `Bun · registry.replace 缝` |
| ②③ 的 diff 目标 | `src/plugins/pricing.ts`：`-` / `+` 只列变化行 | `src/plugins/` 下的临时副本 `.pricing-r{rev}.ts`：每次都是**新文件**，所以 diff 整份是 `+` |
| ③ 的拦截原因 | `Error: invalid component at …` | `导出校验失败：apply 不是函数` |
| ④ 的演示 | 完整 host-module 场景（文件 v1→v2，进程内仍 v1） | 一句话说明这是 Node 模块缓存层边界 |
| 收尾 | `还原前后 src/plugins/pricing.ts`（7折 → 9折） | 无（Bun 没改过原文件） |

除这五处外两份逐行一致（启动日志的顺序归一见场景①的机制），跨运行时可逐行比对；在仓库根目录跑 `pnpm run check:outputs C06-cordis-hmr-demo` 可分别复核两份落盘。

## 7 文件与验证

```text
C06-cordis-hmr-demo/
├── package.json / tsconfig.json / pnpm-workspace.yaml
├── cordis.yml                  # 装配清单：三插件 + hmr（初始禁用）+ runner
└── src/
    ├── seam.ts                 # pricing 服务类型契约 + 启动日志缓冲（并发 apply 的顺序归一）
    ├── host.ts                 # 启动引导（静态 import host-marker.ts）
    ├── host-marker.ts          # 静态入口标记（场景④验证 skipped）
    ├── index.ts                # runner：驱动四个场景 + 改动前后 diff + 崩溃恢复清理
    ├── index.test.ts           # 3 条断言（注入 / 无关 uid 不变 / replace 参数校验）
    └── plugins/
        ├── pricing.ts          # 被热替换的定价插件（9折 → 8折 → 7折）
        ├── checkout.ts         # 依赖 pricing 的结账插件（级联刷新）
        └── heartbeat.ts        # 无关的心跳插件（全程保持 #1）
```

## 8 延伸阅读

想看 `reconcile` 缓存驱逐、事务排队与 `registry.replace` 的完整源码实现，见 [hmr/src/index.ts](../../sources/cordis/packages/hmr/src/index.ts)、[registry.ts](../../sources/cordis/packages/core/src/registry.ts) 与 [fiber.ts](../../sources/cordis/packages/core/src/fiber.ts)。

## 9 本篇不覆盖

- **声明式热更新传播（`accept` / `decline`）与文件监听模式**：见 `sources/cordis/packages/hmr/src/index.ts`。
- **配置树 `Spec` 与 `group` / `disabled` 机制**：[C05 篇](../C05-cordis-loader-demo/README.md)。
- **`include` 子树与配置回写**：[C08 篇](../C08-cordis-include-patches-demo/README.md)。

## 10 小结

HMR（热替换）的本质是**先校验、再原位换 `runtime`**：导出写坏时直接拦截并保住线上旧实例；导出合法时只更新 Fiber 背后的 `runtime` 并令 `_revision++`，从而在不重建 Fiber 的前提下让依赖方自动刷新、无关插件纹丝不动。每个回合的 `-` / `+` 对照让「文件改了 / 代码换了 / Fiber 没换」三件事分开可见，不必只信叙述。

上一篇：[C05 · Cordis 的 spec 示例](../C05-cordis-loader-demo/README.md) ｜ 下一篇：[C07 · Context 派生与程序化装配](../C07-cordis-context-derive-demo/README.md)
