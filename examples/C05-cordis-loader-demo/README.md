# C05 · Cordis 的配置装配（spec）示例

手写 `ctx.use()` 没法声明式禁用、不能不重建 Fiber 就热改配置、也没法在配置里给插件追加依赖。cordis 4.0.0-rc.15 把旧的 `@cordisjs/loader` 拆成 **`@cordisjs/spec` + `@cordisjs/group` + `@cordisjs/include`** 三件套：`spec` 负责一条声明，`group` 负责一组声明，`include` 把 YAML 文件变成声明树。

本示例用「**通知中心配置清单**」一个故事讲完三个核心能力：`group` / `disabled` / 配置层 `inject`、只改 `config` 时的就地刷新、以及 `disabled` 启停与依赖失供；runner 在 root 内存树上创建 `mailer`，不改写 [cordis.yml](cordis.yml)。全程离线、无需 key（Node ≥22.18 / Bun ≥1.4.4）。

> **先跑起来**
>
> ```bash
> cd examples/C05-cordis-loader-demo
> pnpm install
> pnpm start          # 打印三个场景：配置行成 Spec → 就地改 config → disabled 启停
> pnpm start:bun
> ```
>
> **学完你能** —— 说清一份 `cordis.yml` 是在**启动那一刻**被 `include` 读成「Spec 树 + Fiber」的，并读懂 `group`、`disabled`、配置层 `inject` 各自落在哪一层、拆出几件 Fiber。
> **前置** —— [C01 篇](../C01-cordis-seam-demo/README.md)（服务与 `inject`）、[C02 篇](../C02-cordis-fiber-demo/README.md)（Fiber 六态）；全程离线，不需要 key。

> **引用口径**：本篇源码摘录与行号对应本仓上游快照 `sources/cordis` v4.0.0-rc.15（`packages/spec/src`、`packages/group/src`、`packages/include/src`），与示例锁定版本 `cordis 4.0.0-rc.15` / `@cordisjs/spec 1.0.0-rc.0` 一致。

## 1 机制：一行配置怎么变成 Fiber

记三层对应关系即可：**配置行（YAML）→ `Spec`（声明）→ `Fiber`（运行态）**。这张图把三层并排画出来：左列是写下来的数据，中列和右列都是**嵌套框**——框住谁，谁就挂在谁下面。

![配置行 → Spec 树 → Fiber 容器：一行配置的三层落点](diagrams/entry-fiber-layers.svg)

交互版：[entry-fiber-layers.html](diagrams/entry-fiber-layers.html) · IR 源：[entry-fiber-layers.architecture.json](diagrams/entry-fiber-layers.architecture.json)

读图指引：三列是同一行配置的三个落点——**左列配置行**、**中列 Spec 树**、**右列 Fiber 容器**；六行按树的**先序**排（父在上、子在下），所以同一行在三列里是同一条水平线上的三个盒子。

### 1.1 三层各是什么

1. **配置行只是数据**：`cordis.yml` 的字面行，或运行时 `ctx.registry.use(Spec, …)` 送进内存树的行。
2. **`Spec` 是一条声明**：`@cordisjs/spec` 的 `Spec` 组件在**自己的 fiber** 里完成 import、解析 `inject`、应用 `disabled` / `isolate` / `config`，并提供 `update()` / `settle()`（[spec/src/index.ts](../../sources/cordis/packages/spec/src/index.ts)）。
3. **`Fiber` 才承载插件**：`disabled` 行只有 Spec、没有任何 Fiber；配置层 `inject` 非空时 Spec 拆出一件 `outerFiber` 等依赖，再由它建出 `innerFiber` 跑插件；其余行只有一件 inner Fiber。

### 1.2 `group` 是 `@cordisjs/group` 的一行声明

rc.15 起不再有 `group: true` 这个 loader 关键字。分组的 `config` 必须标成 **`!!raw`**，表示“这是一串子声明，先别求值”：

```yaml
- id: notifications
  name: '@cordisjs/group'
  config: !!raw
    - id: welcome-task
      name: ./src/plugins/reporter.ts
      inject: [mailer]
    - id: night-task
      name: ./src/plugins/reporter.ts
      disabled: true
```

- **校验**：`Group.Config` 要求 `config` 是数组，每个子声明必须有 `id`，同组内 `id` 不得重复（[group/src/index.ts](../../sources/cordis/packages/group/src/index.ts)）。
- **谁去创建子行**：`Group` 在构造时为每条声明 `ctx.registry.use(Spec, decl, …)`，并把子 Spec 的 `commit` 写回自己的 `config`；卸载时逐条 `dispose()`。
- **`group` 行自己的 disabled**：分组也有一条 Spec；父链上任何一行 disabled，子行都不会建 Fiber。

### 1.3 为什么 `pnpm start` 一上来就已经有 Fiber 了

**CLI 启动时就把 yml 建完了**。`pnpm start` 跑的是 `cordis` 这个 CLI，它的启动器依次 `use(Fs)` / `use(NodeFs)` / `use(Include)`，然后 `Include` 把 `cordis.yml` 读成根组，`Spec.settle()` 等整棵树稳定（[packages/core/bin.js](../../sources/cordis/packages/core/bin.js)）。

所以 [src/index.ts](src/index.ts) 里的 `run()` 只是**第一个观察者**：`await host.settle()` 之后按 id 取 `welcome-task` / `night-task` 的 Spec，而不是自己去建它们。它自己也是 yml 的最后一行（`runner`），同样是被 `include` 建出来的。

一句话：**「启动就有 Fiber」= yml 在启动时被 include 逐行变成 Spec 并 settle 过了**；运行时 `ctx.registry.use(Spec, …)` 只是往同一棵树里再挂一行。

### 1.4 配置层 `inject` 怎么把一行拆成 outerFiber + innerFiber

拆不拆，只看 `Spec` 的 `inject` 是否非空（[spec/src/index.ts](../../sources/cordis/packages/spec/src/index.ts) 的 `_start()`）：

```ts
if (!Object.keys(this._inject!).length) {
  new SpecRuntime(this.ctx)          // 只有一件 inner Fiber
} else {
  this._outerFiber = this.ctx.registry.use({ ... inject: this._inject ... })
}
```

（完整实现见 `Spec._start()`；这里只示意“有没有 outer”。）

- `inject` 来自 yml 行上的 `inject:`（配置层），**不是**插件源码里写死的 `inject`。
- `outerFiber` 就是一件普通的 cordis Fiber：依赖没齐时停在 `PENDING`，`apply` 不执行。
- 依赖齐了以后，outer 的 `apply` 建出 `innerFiber` 跑插件；outer 一卸载，inner 跟着走。
- 插件源码里的 `inject` 只影响 inner Fiber 自己排队，不会拆层（本示例的 `runner` 就是单层）。

### 1.5 `update()` 按 diff 决定「原地改配置」还是「拆了重装」

`Spec.update()` 把新声明交给 spec fiber 的 `update()`；`Spec._update()` 先比较 `isolate`，再看 `disabled`，然后比较 `inject` 集合（变了才重建 outer），最后才把新 `config` 交给 `SpecRuntime.update()`。只有 `config` 变了时，运行时直接 `innerFiber.update(config)`，Fiber 的 `uid` 不变——这就是场景②。

### 1.6 两棵树的持久化边界

`cordis.yml` 挂在 `Include` 下：`include.update()/create()/remove()` 会排 journal 并回写文件；而 `ctx.registry.use(Spec, …)` 直接建在 root 上的 Spec 不归 Include 的 `_specs` 管，`Include.commit()` 会忽略它——所以示例把运行时 `create` / `update` 放在 root 内存树执行，保证 `cordis.yml` 保持干净。

![C05 · 谁把配置送进声明树：三类输入与三行结果](diagrams/loader-code-map.svg)

读图指引：这张图只回答「谁把什么交给 Spec 树、又挂出了哪几行」。`cordis CLI` 从上方装基础设施（Fs / NodeFs / Include），`cordis.yml` 从左侧交进声明树，`runner` 从下方 `ctx.registry.use(Spec, …)`；Spec 树在右侧把 `mailer` 挂到 root 内存树（不碰 yml），`mailer` 再喂给等它的 `welcome-task`。交互版：[loader-code-map.html](diagrams/loader-code-map.html) · IR 源：[loader-code-map.architecture.json](diagrams/loader-code-map.architecture.json)

![Spec.update 的决策分支](diagrams/entry-update.svg)

读图指引：上排是 `update()` 的直线通路——存旧值 → 合并声明 → 检查 `disabled`；命中「是」就向下停在「已禁用」，否则从 `update()` 向下走「未禁用」这条强调线：isolate / inject 变了就重建，只有 `config` 变了则原地刷新。交互版：[entry-update.html](diagrams/entry-update.html) · IR 源：[entry-update.architecture.json](diagrams/entry-update.architecture.json)

## 2 场景①：配置行 → Spec → Fiber（`group`、`disabled` 与配置层 `inject`）

**装配**——[cordis.yml](cordis.yml) 声明了一个分组 `notifications`（`config: !!raw`，两条子行）：等待 `mailer` 的 `welcome-task`、直接禁用的 `night-task`（注意 [src/plugins/reporter.ts](src/plugins/reporter.ts) 源码里没有写 `inject`，`inject` 只写在 yml 这一行上）：

```yaml
- id: notifications
  name: '@cordisjs/group'
  config: !!raw
    - id: welcome-task
      name: ./src/plugins/reporter.ts
      inject: [mailer]
      config: { task: 欢迎信 }
    - id: night-task
      name: ./src/plugins/reporter.ts
      disabled: true
      config: { task: 夜间简报 }
```

**驱动**——[src/index.ts](src/index.ts) 先检查启动时状态，再在内存树上用 `Spec` 组件创建一行 `mailer`：

```ts
const mailerFiber = ctx.registry.use(Spec, {
  id: 'mailer', name: './src/plugins/mailer.ts', config: { channel: '正式通道' },
}, { getStack: ctx.fiber.options.getStack })
await mailerFiber
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 3–10 行）：

```text
① 配置树加载完成（mailer 尚未上线）：
   welcome-task  配置禁用=false  outer=PENDING  inner=（无）
   night-task    配置禁用=true   outer=（无）  inner=（无）
   [mailer] apply #1，渠道 = 正式通道
   [reporter:欢迎信] apply #1，发信渠道 = 正式通道
   mailer 上线后：welcome-task outer=ACTIVE / inner=ACTIVE
```

**机制**——`disabled: true` 的 `night-task` 仍有 Spec，但 Spec 在 `disabled` 分支直接 `_stop()`，不建任何 Fiber（`outer` 与 `inner` 都是 `（无）`）；写了 `inject: [mailer]` 的 `welcome-task` 在启动时就建了 `outerFiber`、停在 `PENDING` 等 `mailer`（见 1.3、1.4）。

## 3 场景②：只改 `config`——就地刷新，Fiber 不重建

**装配**——沿用场景①在内存树创建的 `mailer` 行（`channel: '正式通道'`）。

**驱动**——记下 `mailer` 的 `innerFiber.uid`，然后只改 `config`：

```ts
const uidBefore = innerOf(mailer)!.uid
await mailer.update({ ...mailer.config, config: { channel: '备用通道' } })
await mailer.settle()
const uidUnchanged = uidBefore === innerOf(mailer)!.uid
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 12–15 行）：

```text
② 只改 config：就地 patch，Fiber 不重建：
   [mailer] apply #2，渠道 = 备用通道
   [reporter:欢迎信] apply #2，发信渠道 = 备用通道
   mailer innerFiber uid 不变？ true（只重载配置快照，不拆建 Fiber）
```

**机制**——`name` 与 `inject` 未动、只有 `config` 变了，`SpecRuntime.update()` 便跳过重建，直接 `innerFiber.update(next.config)`；`mailer` 仍是同一个 Fiber 实例（`uid` 不变），新配置重跑 `apply #2` 后下游 `welcome-task` 也同步拿到 `备用通道`。

## 4 场景③：`disabled` 开关——停用即卸载，启用等于重装

**装配**——沿用场景②的 `mailer` 与 `welcome-task`。

**驱动**——先把 `mailer` 设为 `disabled: true`，等它和下游状态稳定后再改回 `disabled: false`：

```ts
await mailer.update({ ...mailer.config, disabled: true })
await waitFor(() => ctx.get('mailer') === undefined && stateOf(outerOf(welcome)) === 'PENDING')
await mailer.update({ ...mailer.config, disabled: false })
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 17–21 行）：

```text
③ disabled 开关：停用即卸载，启用等于重装：
   停用 mailer 后：mailer inner=（无）（已清空），welcome-task outer=PENDING / inner=（无）
   [mailer] apply #3，渠道 = 备用通道
   [reporter:欢迎信] apply #3，发信渠道 = 备用通道
   启用 mailer 后：mailer=ACTIVE，welcome-task outer=ACTIVE / inner=ACTIVE（apply 重新计数）
```

**机制**——`disabled: true` 让 `SpecRuntime` 直接 `_stop()`：inner Fiber 被 dispose（settle 后引用清空），`mailer` 服务消失；失去 `mailer` 后，`welcome-task` 的 `outerFiber` 退回 `PENDING` 等待。再改回 `disabled: false` 时，Spec 重新 import 并建全新 inner Fiber，所以 `apply` 计数跳到 `#3`。

## 5 运行

```bash
cd examples/C05-cordis-loader-demo
pnpm install
pnpm start             # Node 下跑完整三场景（不修改 cordis.yml）
pnpm run start:bun     # Bun 下跑，输出逐行一致
pnpm run test          # 运行 2 条断言（src/index.test.ts）
pnpm run typecheck     # tsc --noEmit 类型校验
```

完整双运行时输出见 [runtime/out-node.txt](runtime/out-node.txt) 与 [runtime/out-bun.txt](runtime/out-bun.txt)（除首行调用回显外逐行一致）。

## 6 文件与验证

```text
C05-cordis-loader-demo/
├── package.json / tsconfig.json / pnpm-workspace.yaml
├── cordis.yml                  # 只读装配清单：notifications 分组 + runner
└── src/
    ├── index.ts                # runner：驱动三个场景
    ├── index.test.ts           # 2 条断言（依赖顺序激活 / 停用失供）
    └── plugins/
        ├── mailer.ts           # 邮件渠道提供者（记录 apply 次数）
        └── reporter.ts         # 任务执行者（源码无 inject，由 yml 注入）
```

## 7 延伸阅读

想看 `Spec` 的完整声明生命周期，见上游源码 [spec/src/index.ts](../../sources/cordis/packages/spec/src/index.ts)；`Group` 怎么把一组声明变成子 Spec 见 [group/src/index.ts](../../sources/cordis/packages/group/src/index.ts)；`Include` 怎么把 yml 读成根组并回写见 [include/src/index.ts](../../sources/cordis/packages/include/src/index.ts)。

## 8 本篇不覆盖

- **`isolate` 命名域细节**：[C04 篇](../C04-cordis-isolate-demo/README.md)。
- **`include` 子树、`applyPatches`、`!!js` 标签与配置文件回写**：[C08 篇](../C08-cordis-include-patches-demo/README.md)。
- **HMR 原位代码替换**：[C06 篇](../C06-cordis-hmr-demo/README.md)。
- **代码侧 `ctx.use()` 四种插件形态**：[C07 篇](../C07-cordis-context-derive-demo/README.md)。

## 9 小结

`spec` 把配置树落成 `Spec → Fiber` 的活对象树：`@cordisjs/group` + `config: !!raw` 让一行的 `config` 变成子声明列表；`disabled: true` 让一行不建任何 Fiber；配置层 `inject` 借 `outerFiber` 替插件等齐依赖、再由它建出 `innerFiber`（源码里的 `inject` 不拆层）；运行时 `update()` 只改 `config` 时保留原 Fiber 就地刷新，切换 `disabled` 则是彻底卸载与重装。

上一篇：[C04 · Cordis 的 isolate 示例](../C04-cordis-isolate-demo/README.md) ｜ 下一篇：[C06 · Cordis 的 HMR 示例](../C06-cordis-hmr-demo/README.md)
