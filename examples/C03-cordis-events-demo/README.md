# C03 · Cordis 的事件示例

本示例演示 cordis 事件系统的五种派发模式：`emit` / `parallel` / `serial` / `bail` / `waterfall`，外加两条规则——监听器随插件卸载自动摘除，`internal/dispatch` 是能看到全部事件的观测入口。seam 示例讲谁提供谁消费，fiber 示例讲插件的生命周期，这一篇讲插件之间怎么通信：cordis 的事件系统不是 EventEmitter 的换皮，同一套注册机制上，五个派发方法对应五种控制流——手写总线只有一种 `emit`，语义靠约定、错误处理不一致、插件卸载后监听器还会泄漏；cordis 把控制流语义做进派发方法、把监听器生命周期绑进 fiber：注册走 `ctx.on()`，派发按语义选方法。

![C03 · cordis events 示例的代码逻辑：五种派发入口 → 监听器即 effect](diagrams/events-code-map.svg)

交互版：[events-code-map.html](diagrams/events-code-map.html) · IR 源：[events-code-map.architecture.json](diagrams/events-code-map.architecture.json)

读图指引：先看 runner 往下派发到「五种派发入口」，再看它往右到 `ctx.on / ctx.once`，最后看 `listener.ts` 与 `state.ts` 的命中顺序；`internal/dispatch` 是观测入口，不参与业务。

> **先跑起来**
>
> ```bash
> cd examples/C03-cordis-events-demo
> pnpm install
> pnpm start          # 打印 ①～⑤ 五段：emit/parallel → bail/serial → waterfall → 监听器即 effect → internal/dispatch
> ```
>
> **学完你能** —— 为「广播 / 询问 / 委托 / 并发收错」四种意图各挑一个对的派发方法，并避开 `isBailed` 的三值判定与 inner 无参这两处契约陷阱。
> **前置** —— 建议先读 [C01 篇](../C01-cordis-seam-demo/README.md)（服务与事件两种通知方式）；全程离线，不需要 key。

## 1 机制：五个派发方法共用一个预处理 _resolve

五个方法的差别全在「筛完监听器之后怎么跑」；筛之前是同一段 `_resolve()`（events.ts:84-94）：shift 掉可选的 thisArg 与事件名、必要时触发 `internal/dispatch`、按 `Context.filter` 筛监听器。

![五种事件派发模式](diagrams/dispatch-modes.svg)

交互版：[dispatch-modes.html](diagrams/dispatch-modes.html) · IR 源：[dispatch-modes.architecture.json](diagrams/dispatch-modes.architecture.json)

读图指引：左列同步（`emit` / `bail` / `waterfall`），右列异步（`parallel` / `serial`）；中间是两条「非空返回值」路径共用的判定 `isBailed`。

| 方法 | 同步/异步 | 中断条件 | 返回值 | 错误语义 | 位置 |
|:--|:--|:--|:--|:--|:--|
| `emit` | 同步 | 不中断，广播给全部监听器 | `void` | 不接异常：一个监听器抛错，后面的不再执行，异常原样穿透到调用点 | events.ts:119 |
| `parallel` | 异步 | 不中断，`allSettled` 等全部 settle | `Promise<void>` | 收齐全部错误，失败聚成带事件名的 `AggregateError` 一起抛 | events.ts:108 |
| `bail` | 同步 | 首个 `isBailed` 的返回值即中断 | 该值（非空判定，不是 truthy） | 认领即停；无人认领返回 `undefined` | events.ts:135 |
| `serial` | 异步 | 同 bail，逐个 `await` | `Promise<该值>` | 同 bail，只是异步版 | events.ts:126 |
| `waterfall` | 同步 | 由监听器调不调 `next()` 决定 | 链的值 | 不接异常；链是派发时刻的快照 | events.ts:144 |

行号口径（两套，别混）：上表与场景节正文里的 `events.ts:行` 指示例实际运行的上游快照 `sources/cordis/packages/core/src/events.ts`（cordis 4.0.0-rc.15）；标「fork 摘录」的代码块来自 fork `sources/deepseek-harness/vendor/cordis/src/events.ts`（DSH 内置的 4.2.0），行号只对 fork 成立。两版实现已经分叉，对照时看符号不要看行号：上游 `_resolve` 返回三元组 `[thisArg, hooks, name]`（`hooks` 是 Hook 对象，不是 callback），`waterfall` 改用索引推进并跳过 `removed`，`register` 登记 `{ ctx, callback, ...options }` 并用 `unregister(name, hook)` 注销。逐行读上游见 [events.ts](../../sources/cordis/packages/core/src/events.ts)。

fork 摘录·`_resolve`（events.ts:162-171），五个方法共同的第一步：

```ts
private _resolve(type: string, args: any[]) {
  // args 形如 [thisArg?, name, ...payload]：shift() 原地删掉并返回首元素，这里先把可选的 thisArg 摘走
  const thisArg = typeof args[0] === 'object' || typeof args[0] === 'function' ? args.shift() : null
  const name: string | symbol = args.shift()
  if ((typeof name !== 'string' || !name.startsWith('internal/')) && this._hooks['internal/dispatch']?.length) {
    this.emit('internal/dispatch', type, name, args, thisArg)
  }
  const filter = thisArg?.[Context.filter]
  return [thisArg, (this._hooks[name] || [])
    .filter(hook => hook.global || !filter || filter.call(thisArg, hook.ctx)).map(hook => hook.callback)] as const
}
```

四件事一次做完：shift 出可选 thisArg 与事件名；非 internal 事件且存在观测器时补发 `internal/dispatch`（⑤ 的观测入口就是这一行，`?.length` 保证没有观测器时零开销）；取 thisArg 上的 `Context.filter`（isolate 篇的事件过滤从这里进来）；filter + map 产出**新数组**——「链是派发时刻的快照」的出处。parallel 拿到这个数组后是 `Promise.allSettled`，rejected 收集成 `AggregateError` 抛（fork events.ts:191-196）。

## 2 ① emit 与 parallel：两种错误语义

**装配**——监听器都注册在 runner 里（①～③、⑤ 都如此，只有 ④ 走 yml 插件行）：`lab/report` 挂两个异步上报，A sleep 20ms 后打印完成，B 如下、sleep 10ms 就抛错；`lab/boom` 再挂一个同步抛错的：

```ts
ctx.on('lab/report', async () => {
  await sleep(10)
  throw new Error('上报 B 失败')
})
```

**驱动**——先用两个普通监听器广播 `lab/notice`（实测前两行，注册就是两个普通的 `ctx.on`）；然后 parallel 收错一次（emit 的对照见实测末行——对 `lab/boom` 做一次 emit，同一个 try/catch 里接到的是监听器原样穿透的错误）：

```ts
try {
  await ctx.parallel('lab/report', 'metrics')
} catch (error) {
  const agg = error as AggregateError
  console.log('   parallel 抛 AggregateError：', agg.message, '，错误数 =', agg.errors.length)
}
```

**实测**：

```text
① emit 与 parallel：同步广播 vs 并发上报
   [监听器 1] 收到 hello
   [监听器 2] 收到 hello
   [上报 A] 完成 metrics
   parallel 抛 AggregateError： one or more listeners of event "lab/report" failed ，错误数 = 1
   emit 不接异常，直接穿透： 监听器抛错
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 1–6 行）

**机制**——两种错误语义见第 1 节表（emit 一个监听器抛错，后面的不再执行、异常穿透到调用点；parallel 等全部 settle，失败聚成带事件名的 `AggregateError`）。实测里 A 的完成日志先于 AggregateError 出现——B 在 10ms 就失败了，parallel 仍等到 20ms A 完成才抛错，「收集全部错误」的字面意思；emit 的对照里 `监听器抛错` 原样穿透到调用方的 catch。

## 3 ② bail 与 serial：0 也算认领

**装配**——bail 侧五个监听器依次返回 `undefined / null / false / 0 / 'E'`，谁被问到就记进 asked（D 如下；A、B、C 同形，E 返回 'E'）；serial 侧三个异步监听器分别返回 null、'异步认领者'，第三个埋一个「不会被执行」的 throw：

```ts
const asked: string[] = []
ctx.on('lab/claim', () => {
  asked.push('D(返回 0)')
  return 0
})
```

**驱动**——bail 同步问一轮，serial 逐个 await：

```ts
const answer = ctx.bail('lab/claim', '谁来处理？')
// 0 也算非空：不写结论，直接调 isBailed 把判定打出来
console.log(`   bail 结果： ${answer}（isBailed(${JSON.stringify(answer)}) = ${isBailed(answer)}，所以停在这里）`)
console.log('   被问到的监听器：', asked.join(' → '))
const asyncAnswer = await ctx.serial('lab/claim-async', '谁来处理？')
console.log(`   serial 结果： ${asyncAnswer}（逐个 await，认领即停）\n`)
```

**实测**：

```text
② bail 与 serial：首个「非空」返回值即认领，0 也算非空
   bail 结果： 0（isBailed(0) = true，所以停在这里）
   被问到的监听器： A(undefined) → B(null) → C(false) → D(返回 0)
   serial 结果： 异步认领者（逐个 await，认领即停）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 8–11 行）

**机制**——bail 是询问式派发：「谁来处理？」依次问监听器，首个「非空」返回值即认领并中断。判定只有三行（events.ts:6-8）：

```ts
export function isBailed(value: any) {
  return value !== null && value !== false && value !== undefined
}
```

注意它**不是** truthy 判定：`0`、`''`、`NaN` 都算认领。要表达「我不处理」，必须显式返回 `null`、`false` 或什么都不返回；意外返回一个计数 0，整条链就被你截断了。serial 是 bail 的异步版（逐个 `await`，同样认 `isBailed`）。

## 4 ③ waterfall：洋葱模型

![waterfall：监听器组成中间件链](diagrams/waterfall-chain.svg)

交互版：[waterfall-chain.html](diagrams/waterfall-chain.html) · IR 源：[waterfall-chain.sequence.json](diagrams/waterfall-chain.sequence.json)

**装配**——三条轨迹：全链委托（A、B 都让行）、中途否决（外层让行、接管不让）、重复调 next：

```ts
ctx.on('lab/wrap', (_text, next) => `【A】${next()}`)
ctx.on('lab/wrap', (_text, next) => `【B】${next()}`)
// inner 以无参形式执行：拿不到 '原始文本'，只能自带默认值
ctx.on('lab/gate', (_text, next) => `【外层】${next()}`)
ctx.on('lab/gate', () => '【接管】')   // 不调 next：下游与 inner 全部跳过
```

**驱动**——三次 waterfall，末位参数都是调用方给的兜底 inner（第三条轨迹的监听器是 `(_text, next) => { next(); return next() }`，把 next 连调两次，抛出的错误被 try/catch 接住打印，见实测末行）：

```ts
console.log('   全链委托：', ctx.waterfall('lab/wrap', '原始文本', () => '【base】'))
console.log('   中途否决：', ctx.waterfall('lab/gate', 'x', () => '【base】'))
```

**实测**：

```text
③ waterfall：洋葱模型，next() 委托，不调 next 即否决
   全链委托： 【A】【B】【base】
   中途否决： 【外层】【接管】
   重复调 next： next() called multiple times
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 13–16 行）

**机制**——fork 摘录·`waterfall`（events.ts:246-261），三个动作撑起整个洋葱模型：

```ts
waterfall(...args: any[]) {
  const [thisArg, callbacks] = this._resolve('waterfall', args)
  const inner = args.pop()
  const dispatch = () => {
    const callback = callbacks.shift()
    if (!callback) return inner()
    let called = false
    const next = () => {
      if (called) throw new Error('next() called multiple times')
      called = true
      return dispatch()
    }
    return Reflect.apply(callback, thisArg, [...args, next])
  }
  return dispatch()
}
```

`args.pop()` 取出末位兜底 inner；不调 next 就不递归，下游与 inner 全跳过；重复调 next 被闭包里的布尔挡住；`[...args, next]` 浅拷贝一层。进入时从外到内、返回时从内到外，与 Koa 中间件同构，但有两处关键差异：`next()` 是裸闭包不是 Promise（同步友好）；链成员每次派发经 filter 现算、随 fiber 自动回收。

**必守契约**（两条，写错就静默改变语义）：

- **inner 以无参形式执行**（`return inner()`，events.ts:151）：拿不到业务参数，只能自带默认值。
- **纯观察也必须 `return next()`**：否则等于否决整条链——waterfall 里没有「旁路监听」这个选项。

**派发语义**（派发那一刻就定下的两条）：

- **链是派发时刻的快照**：`_resolve` 过滤产出新数组，派发期间新注册的监听器不影响本次链、派发期间注销的经 `removed` 标志跳过，别指望在监听器里注册下一个监听器来「动态接链」。
- **浅拷贝只复制一层**：重新赋值参数元素不会传导给下游，修改对象元素的内容仍然共享可见，想改写下游看到的东西，改对象内容或靠返回值加工。

## 5 ④ 监听器即 effect：prepend 定顺序，once 只响一次，随 fiber 回收

**装配**——这次监听器不再是 runner 现场注册，而是 [cordis.yml](cordis.yml) 里声明的插件行（初始禁用，驱动里启用）。listener.ts 整个插件就这三行注册：

```ts
export function apply(ctx: Context) {
  ctx.on('lab/ping', () => hits.push('普通'))
  // 前置监听器
  ctx.on('lab/ping', () => hits.push('prepend'), { prepend: true })
  ctx.once('lab/ping', () => hits.push('once'))
}
```

**驱动**——runner 手动 `on` 一个，启用插件行，两次 emit、手动摘、dispose、再 emit：

```ts
const off = ctx.on('lab/ping', () => hits.push('手动'))
// listener 插件在 cordis.yml 里声明为 disabled: true，这里启用它
const listener = row(ctx, 'listener')
await listener.update({ disabled: false })
ctx.emit('lab/ping')
ctx.emit('lab/ping')
off()                        // on() 返回注销函数，手动监听随调随摘
await listener.dispose()
ctx.emit('lab/ping')         // fiber 已卸载：这次 emit 什么也不发生
```

**实测**：

```text
④ 监听器即 effect：prepend 定顺序，once 只响一次，随 fiber 回收
   命中顺序： prepend → 手动 → 普通 → once → prepend → 手动 → 普通
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 18–19 行）

**机制**——`on` 最终走 `register`，注册包在 fiber effect 里（events.ts:163-171），返回值是注销函数，fiber 卸载时监听器自动摘除。fork 摘录·`register`（events.ts:263-270）：

```ts
private register(label: string, name: string | symbol, callback: any, options: EventOptions): () => void {
  const method = options.prepend ? 'unshift' : 'push'
  return this.ctx.fiber.effect(() => {
    const hooks = this._hooks[name] ??= []
    hooks[method]({ ctx: this.ctx, callback, ...options })
    return () => this.unregister(name, callback)
  }, label)
}
```

实测命中顺序里 prepend 排最前、③ 里 prepend 是更外层（更高拦截优先级），都从 `hooks[method]` 这一行来；清理函数挂在 fiber 上，dispose 时按 [C02 篇第 4 节「场景③：可逆 effect」](../C02-cordis-fiber-demo/README.md#4-场景③可逆-effect逆序启动并发执行) 的流程自动执行。once 不是特殊注册类型，就是一层包装——fork 摘录·`once`（events.ts:317-323）：

```ts
once(name: string | symbol, listener: (...args: any) => any, options?: boolean | EventOptions) {
  const dispose = this.on(name, function (...args: any[]) {
    dispose()
    return listener.apply(this, args)
  }, options)
  return dispose
}
```

`dispose()` 在 `listener` 之前执行——回调内部再 emit 同一事件时，自己已经不在链上，不会递归触发自身（上游包装同形，events.ts:200-206）：「自摘发生在回调之前」不是时序巧合，是这两行的书写顺序。命中记录放在共享模块 `src/seam.ts`（`export const hits: string[] = []`）——跨插件传状态用共享模块，不用全局变量。

## 6 ⑤ internal/dispatch：全量观测入口

**装配**——观测器就一个监听器：

```ts
const trail: string[] = []
ctx.on('internal/dispatch', (mode, name) => {
  trail.push(`${mode}:${String(name)}`)
})
```

**驱动**——四种派发各跑一次：

```ts
ctx.emit('lab/quiet')
ctx.waterfall('lab/wrap', 't', () => 'base')
await ctx.serial('lab/claim-async', 'q')
ctx.bail('lab/claim', 'q')
console.log('   观测到：', trail.join(' '))
```

**实测**：

```text
⑤ internal/dispatch：全量事件流的观测入口
   观测到： emit:lab/quiet waterfall:lab/wrap serial:lab/claim-async bail:lab/claim
   再 emit('internal/lab-self-test') 后观测条数 4 → 4（internal/ 不上报，避免递归观测自身）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 21–23 行）

**机制**——`_resolve` 里的一行审计钩子（events.ts:87-89）：非 `internal/` 开头的字符串事件与 symbol 事件，只要存在 `internal/dispatch` 监听器，就额外发一次 `emit('internal/dispatch', type, name, args, thisArg)`——观测者收到的四个参数依次是派发类型、事件名、参数数组、thisArg。`internal/` 开头的事件不上报，否则观测器会递归观测自身；没有观测者时 `?.length` 直接跳过，零开销。dsh 的轨迹记录与可视化埋点就站在这入口上。

## 7 运行

```bash
cd examples/C03-cordis-events-demo
pnpm install             # cordis + include / spec 依赖
pnpm start               # cordis CLI 读 cordis.yml（Node）：打印 ①～⑤ 的完整时序
pnpm run start:bun       # Bun 下直接跑 cordis 的 bin.js：正文逐行一致
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
pnpm test                # node:test：5 条断言（Bun 侧用 pnpm run test:bun）
```

完整装配就两行（listener 初始禁用 + runner），①～③、⑤ 的监听器都是 runner 现场注册、④ 经 Spec.update({ disabled }) 启用与卸载 listener 行，见 [cordis.yml](cordis.yml) 与 [src/index.ts](src/index.ts)。`pnpm start` 就是 cordis CLI：`Include` 把每行读成 Spec，Spec import 模块并建 Fiber；runner 按 id 拿 Spec，事件类型声明也写在它里面，脚手架各写法的含义见 [C01 篇第 7 节的速览表](../C01-cordis-seam-demo/README.md#脚手架速览照抄即可原理在-c05-篇展开)。 （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

## 8 文件与验证

```text
C03-cordis-events-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 依赖、双运行时脚本；tsconfig 只做类型检查
├── cordis.yml            # 唯一装配入口：listener（初始禁用）与 runner 两行
├── src/                  # index.ts=runner+事件类型声明 · listener.ts=三种注册 · seam.ts=hits 共享记录
│                         # index.test.ts=5 条 node:test 断言
├── CORDIS-EVENTS-DELIVERY.md   # 深度调研：传递/丢弃/生命周期，含三张原理图（§9 延伸阅读）
└── diagrams/             # 代码逻辑 / 派发模式 / waterfall 时序 / 事件旅程 / 空派发 / 监听器处置 / 观测器否决（各含 SVG / HTML / IR）
```

验证：`pnpm start`（Bun 侧逐行相同）打印 ①～⑤ 五段、末行「演示结束」，与第 2～6 节实测一致；`pnpm run typecheck` 无输出、退出码 0；`pnpm test` 5 条断言全绿（五种派发模式各一条）。在仓库根目录跑 `pnpm run check:outputs C03-cordis-events-demo` 可复核落盘输出。

完整工程，拷走即可离线运行（Node ≥22.18，原生类型擦除；低于此版本改用 Bun）。

## 9 延伸阅读

本文把五个派发方法各自当黑盒观察；机制的逐行深读见 [Cordis 事件机制深度调研：传递、丢弃与生命周期](CORDIS-EVENTS-DELIVERY.md)——无人订阅的空派发全景、一次事件派发的完整旅程、监听器处置、观测器否决、上游与 DSH fork 的派发语义分叉，基于逐行源码阅读（含五派发方法体走读）与双版本探针实测，附四张原理图：

![一次事件派发的完整旅程：从调用到丢弃](diagrams/event-lifecycle.svg)

![无人订阅时的派发：空转、兜底与不重放](diagrams/no-subscriber-delivery.svg)

![监听器处置：三条路径归注销](diagrams/listener-disposal.svg)

![观测器否决：internal/dispatch 抛错穿透整次派发](diagrams/observer-veto.svg)

四图的交互版与 IR 源见深读篇 §3 / §4 / §5 / §6 的对应行。事件与 isolate 过滤的交互见 [C04 篇](../C04-cordis-isolate-demo/README.md)。

## 10 本篇不覆盖

- **带 realm 的事件过滤**（`isolate` 决定谁能收到）：[C04 篇](../C04-cordis-isolate-demo/README.md)。
- **`internal/*` 的其余事件**：本篇只观测 `internal/dispatch`；`internal/update`、`internal/plugin` 等未演，机制在[深读篇 §5.6–§5.7](CORDIS-EVENTS-DELIVERY.md) 展开。
- **HMR 重载时监听器的回收与重放**：现象见 [C06 篇](../C06-cordis-hmr-demo/README.md)，机制依赖 Fiber 的 effect 回收，见 [C02 篇](../C02-cordis-fiber-demo/README.md)。
- **事件名与配置的派生**（`ctx.use` 时的元数据合并）：[C07 篇](../C07-cordis-context-derive-demo/README.md)。

## 11 小结

事件系统的五个方法是五种控制流：emit 广播、parallel 并发收错、bail/serial 询问认领、waterfall 委托改写。选方法就是选错误处理方式与中断条件；`isBailed` 的三值排除和 inner 的无参契约是最容易写错的两处。监听器注册即 fiber effect，卸载自动摘除——事件通信和生命周期管理在 effect 这一层用的是同一套机制。下一篇 isolate 示例讲「哪些监听器看得见这次派发」。

上一篇：[C02 · Cordis 的 fiber 示例](../C02-cordis-fiber-demo/README.md) ｜ 下一篇：[C04 · Cordis 的 isolate 示例](../C04-cordis-isolate-demo/README.md)
