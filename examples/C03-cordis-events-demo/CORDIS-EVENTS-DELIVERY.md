# Cordis 事件机制深度调研：传递、丢弃与生命周期

> **调研对象**：`sources/cordis/packages/core`（上游 **4.0.0-rc.15**，下称「上游」）与
> `sources/deepseek-harness/vendor/cordis`（DSH fork **4.2.0**，下称「fork」）。
> **核心问题**：无人订阅时事件如何传递与丢弃？一次事件派发从调用到丢弃的完整旅程、
> 以及监听器的注册与处置生命周期，各自的内部实现是什么？
> **方法**：逐行读源码 + 双版本并行探针实测（Node v26，两版分别取自 C03 / D01 示例已安装的
> `node_modules`，探针代码见附录 A）。凡标「实测」的结论都有可复现输出。
> **配套示例**：[C03 · 事件示例](README.md)（五种派发的黑盒观察）、
> [C02 · fiber 示例](../C02-cordis-fiber-demo/README.md)（effect 回收）、
> [C04 · isolate 示例](../C04-cordis-isolate-demo/README.md)（事件可见性）。

## 0. 结论速览

1. **无人订阅 = 静默空操作**：`emit` / `parallel` / `serial` / `bail` 不报错、不告警、不入队，
   直接返回（`undefined` 或已决议的 `Promise`）。事件是 fire-and-forget，**没有缓冲、没有重放**。
2. **唯一的例外是 `waterfall`**：零订阅时调用方给的兜底 `inner()` **照常执行**——它是「内置行为」，
   不是订阅者。
3. **`internal/dispatch` 观测的是「派发尝试」而非「投递成功」**：零订阅也触发（实测）；
   观测器里抛错会**否决整次派发**，目标监听器一个都不会跑（实测，DSH 沙箱围栏就用这个）。
4. **监听器即 effect**：注册走 `ctx.fiber.effect()`，fiber 卸载自动摘除；已 dispose 的 fiber 上
   注册抛 `CordisError('INACTIVE_EFFECT')`（实测）。
5. **派发时刻快照**：派发中新增的监听器本次不可见；派发中注销的监听器**上游跳过、fork 不跳过**
   （实测分叉，§5.2）。
6. **`once` 的递归安全性两版不同**：上游递归 emit 下只响 1 次，fork 响 2 次（实测，§5.4）。
7. **filter 全排除 ≡ 无人订阅**：可见性在派发时按 `thisArg[Context.filter]` 现算，不是每 ctx 一条总线。
8. **DSH 有意保留 `events.dispatch()`**：取出过滤后的回调列表逐个 try/catch，绕开 `emit`
   「一个抛错饿死后续监听器」的语义（§7）。

## 1. 存储结构：一张全局钩子表

事件服务是根 Context 上的单例服务（[context.ts:52](../../sources/cordis/packages/core/src/context.ts#L52)
构造 `new EventsService(self)`），所有派生 ctx 经 mixin 共享同一张表
（[reflect.ts:205](../../sources/cordis/packages/core/src/reflect.ts#L205)
`this.mixin('events', ['on', 'once', 'parallel', 'emit', 'serial', 'bail', 'waterfall'])`）。
**「谁能收到」不是靠多个总线，而是靠派发时的 filter**（§3）。

```ts
// 上游 events.ts:45 —— 桶表用无原型对象，'toString'/'__proto__' 都是普通事件名
private _hooks: Record<keyof any, Hook[]> = Object.create(null)

// 上游 events.ts:38-42 —— 每条监听器记录
export interface Hook extends EventOptions {
  ctx: Context        // 注册方 ctx（filter 的判定对象）
  callback: (...args: any[]) => any
  removed?: boolean   // 上游独有：注销标记，派发中跳过用（§5.2）
}
```

要点：

- **桶按需创建、摘空即删**：`register` 里 `this._hooks[name] ??= []`（events.ts:166）；
  `unregister` 摘掉最后一条时 `delete this._hooks[name]`（events.ts:180）。
  测试 [events.spec.ts:96-106](../../sources/cordis/packages/core/tests/events.spec.ts#L96) 钉住此行为。
  无原型对象 + 删空桶意味着派发未注册名（含 `toString`、`__proto__`）不会摸到 `Object.prototype`，
  也不会积累空桶（实测 `emit('__proto__')` 无异常）。
- **`prepend` 就是 `unshift`**（events.ts:164）：前置监听器排更前，waterfall 里是更外层。
- **`hook.ctx` 记录注册方**：mixin 访问器把方法的 `this` 影子化为调用方 ctx，
  所以 `ctx.on()` 登记的是那个 ctx，而不是根——filter 判定的就是它。
- fork 的 `_hooks` 是公开字段（fork events.ts:131），且 **Hook 没有 `removed` 字段**
  （fork events.ts:119-122）——这是两版派发语义分叉的根源。

## 2. 注册路径：`on()` 的五个动作

上游 [events.ts:185-198](../../sources/cordis/packages/core/src/events.ts#L185)，fork 同构（fork events.ts:294-307）：

```ts
on(name, listener, options?) {
  if (typeof options !== 'object') options = { prepend: options }  // boolean 是 prepend 简写
  this.ctx.fiber.assertActive()                    // ① 活性断言
  listener = this.ctx.reflect.bind(listener)       // ② 参数追踪包装
  const result = this.bail(this.ctx, 'internal/listener', name, listener, options)  // ③ 注册拦截
  if (result) return result
  return this.register(label, name, listener, options)  // ④⑤ 入表 + 挂 fiber effect
}
```

① **活性断言**（[fiber.ts:251-254](../../sources/cordis/packages/core/src/fiber.ts#L251)）：
`uid !== null` 即通过；fiber dispose 后 `uid` 置 null，再注册抛
`CordisError: cannot create effect on inactive context`（实测）。
注意 **PENDING（依赖未就绪）不算 inactive**——但 PENDING fiber 的插件体还没执行，
监听器根本无从注册（实测：PENDING 时插件体内拿到的 ctx 尚未赋值）。
监听器的存在区间因此是「fiber ACTIVE 期间插件体执行后 → fiber 卸载」。

② **`reflect.bind`**（[reflect.ts:343-352](../../sources/cordis/packages/core/src/reflect.ts#L343)）：
给 listener 包一层 Proxy，调用时把 `thisArg` 与每个参数经 `getTraceable` 按**注册方 ctx** 追踪——
事件载荷里传的服务会被影子化到监听器的定义侧，服务解析跟着注册方走。

③ **`internal/listener` 是 bail 式注册拦截点**：任何插件可以在这里认领注册、返回替代的 dispose。
内置的唯一认领者是构造期注册的 `internal/update` 特殊路由（§5.6）。

④⑤ **`register` = fiber effect**（上游 events.ts:163-171）：

```ts
private register(label, name, callback, options): Disposable<void> {
  const method = options.prepend ? 'unshift' : 'push'
  return this.ctx.fiber.effect(() => {
    const hooks = this._hooks[name] ??= []
    const hook = { ctx: this.ctx, callback, ...options }
    hooks[method]( hook )
    return () => this.unregister(name, hook)   // 清理函数 = 注销
  }, label)   // label 形如 ctx.on("lab/ping")，出现在 getEffects() 诊断里
}
```

**注册即 effect** 是事件与生命周期的接缝：返回值是幂等的注销函数
（effect wrapper 有 epoch 守卫，[fiber.ts:360-364](../../sources/cordis/packages/core/src/fiber.ts#L360)），
同时挂在 `fiber._disposables` 上，fiber 卸载时自动执行（§5.5）。

## 3. 传递路径：`_resolve` 是五种派发的共同入口

![一次事件派发的完整旅程：从调用到丢弃](diagrams/event-lifecycle.svg)

交互版：[event-lifecycle.html](diagrams/event-lifecycle.html) · IR 源：[event-lifecycle.lifecycle.json](diagrams/event-lifecycle.lifecycle.json)

> **读图指引**：竖着读主链——① 调用 → ② 预处理 → ③ 元事件闸口 → ④ filter 快照 → ⑤ 按模式执行 →
> ⑥ 落定 → ⑦ 丢弃，这是一次**事件**的完整旅程；两条粗黑支线是错误穿透（观测器 throw 在 ③ 就否决，
> 监听器 throw 在 ⑤ 穿透）。注意与 §5 的监听器处置图区分：事件随派发结束消散，监听器随 fiber 回收。

上游 [events.ts:84-94](../../sources/cordis/packages/core/src/events.ts#L84)：

```ts
private _resolve(type: string, args: any[]) {
  // ① 首参是 object/function 就当 thisArg 摘走（否则 thisArg = null）
  const thisArg = typeof args[0] === 'object' || typeof args[0] === 'function' ? args.shift() : null
  const name: string | symbol = args.shift()
  // ② 非 internal/ 字符串事件（symbol 事件也算）且存在观测器 → 补发元事件
  if ((typeof name !== 'string' || !name.startsWith('internal/')) && this._hooks['internal/dispatch']?.length) {
    this.emit('internal/dispatch', type, name, args, thisArg)
  }
  // ③ 按 thisArg 上的 Context.filter 筛监听器；global 监听器豁免
  const filter = thisArg?.[Context.filter]
  const hooks = (this._hooks[name] || [])
    .filter(hook => hook.global || !filter || filter.call(thisArg, hook.ctx))
  return [thisArg, hooks, name] as const
}
```

四件事一次做完，其中三件直接决定「无人订阅」的语义：

- **`this._hooks[name] || []`**：未注册名得到空数组——不抛错、不告警、不入队。
  这就是丢弃的全部实现：**没有专门的丢弃逻辑，空数组走完各派发方法的循环/聚合即结束**。
- **② 的元事件在筛选之前**：`internal/dispatch` 看到的是「这次派发尝试」，
  **与目标事件有没有订阅者无关**（实测零订阅五种模式全部被观测）。
  `internal/` 前缀事件不上报，避免观测器递归观测自身；`?.length` 保证无观测器时零开销。
  观测器收到 `(mode, name, args, thisArg)` 四参，`args` 是**可变引用**（shift 掉 name 后的剩余参数）。
- **③ 的 filter 现算**：`filter.call(thisArg, hook.ctx)` 逐个问「这个监听器的 ctx 看得见吗」。
  **全部被排除时 hooks 为空，与无人订阅完全等价**（实测：filter 不匹配命中 0，匹配命中 1）。
  isolate 的 realm 可见性（C04）就从这里进来。
- **filter + 产出新数组 = 派发时刻快照**：上游快照里是 Hook 对象（带 `removed` 标志），
  fork 是 `.map(hook => hook.callback)` 的**裸回调数组**（fork events.ts:169-170）——
  一字之差，派发中注销的语义两版分叉（§5.2）。

另有一个首参陷阱：`typeof null === 'object'`，所以 `ctx.emit(null, 'evt')` 的 `null` 会被当
thisArg 摘走；载荷对象作首参时必须显式给事件名其后的位置，或意识到它就是 thisArg 形式。

### 3.1 五种派发方法体：内部实现逐行走读

`_resolve` 之后，五种模式的差别全在各自的方法体里（上游 events.ts:108-161，原样摘录）：

```ts
// events.ts:6-8 —— bail/serial 的「认领」判定：三值排除，0 与 '' 都算认领
export function isBailed(value: any) {
  return value !== null && value !== false && value !== undefined
}

// events.ts:119-124 —— emit：同步广播，不接异常
emit(...args: any[]) {
  const [thisArg, hooks] = this._resolve('emit', args)
  for (const hook of hooks) {
    if (!hook.removed) Reflect.apply(hook.callback, thisArg, args)  // 空桶 → 循环零次
  }
}

// events.ts:108-117 —— parallel：并发 + allSettled，错误带事件名聚合
async parallel(...args: any[]) {
  const [thisArg, hooks, name] = this._resolve('parallel', args)
  const results = await Promise.allSettled(hooks.map(async (hook) => {
    if (!hook.removed) return Reflect.apply(hook.callback, thisArg, args)
  }))
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (!errors.length) return                                    // 空桶 → 无 rejected，静默返回
  const label = typeof name === 'symbol' ? String(name) : `"${name}"`
  throw new AggregateError(errors.map(error => error.reason), `one or more listeners of event ${label} failed`)
}

// events.ts:126-133 —— serial：bail 的异步版，逐个 await
async serial(...args: any[]) {
  const [thisArg, hooks] = this._resolve('serial', args)
  for (const hook of hooks) {
    if (hook.removed) continue                                  // 跨 await 也查标志
    const result = await Reflect.apply(hook.callback, thisArg, args)
    if (isBailed(result)) return result
  }
}

// events.ts:135-142 —— bail：同步逐个，首个认领即停
bail(...args: any[]) {
  const [thisArg, hooks] = this._resolve('bail', args)
  for (const hook of hooks) {
    if (hook.removed) continue
    const result = Reflect.apply(hook.callback, thisArg, args)
    if (isBailed(result)) return result                         // 无人认领 → 落出循环返回 undefined
  }
}

// events.ts:144-161 —— waterfall：索引闭包组成中间件链
waterfall(...args: any[]) {
  const [thisArg, hooks] = this._resolve('waterfall', args)
  const inner = args.pop()                                      // 调用方末参 = 兜底，无参调用
  let index = 0
  const dispatch = () => {
    while (hooks[index]?.removed) index++                       // 跳过派发中注销的
    const hook = hooks[index++]
    if (!hook) return inner()                                   // 链尽（含零订阅）→ 兜底
    let called = false
    const next = () => {
      if (called) throw new Error('next() called multiple times')
      called = true
      return dispatch()                                         // 委托下一层；不调 = 否决
    }
    return Reflect.apply(hook.callback, thisArg, [...args, next])
  }
  return dispatch()
}
```

读法（对照旅程图的 ⑤⑥ 两站）：

- **「无人订阅」没有任何专门处理**：空数组让 for 循环零次、`allSettled([])` 无 rejected、
  waterfall 的 `dispatch()` 首次即 `!hook` 走 `inner()`。丢弃就是「空集合走完控制流」，§4 的实测表是这段代码的直接推论。
- **`removed` 检查遍布五处**（emit/parallel 的 `if (!hook.removed)`、serial/bail 的 `continue`、
  waterfall 的 `while` 索引推进）——这就是上游「派发中注销即跳过」的全部实现（§5.2）。
  fork 快照是裸回调，这层检查不存在，语义因此分叉。
- **emit 不接异常**：一个监听器抛错直接穿透到调用点，后续监听器饿死——DSH 保留 `dispatch()`
  自管循环正是为了绕开它（§7）。parallel 则用 allSettled 收齐错误聚成带事件名的 AggregateError。
- **waterfall 的 `called` 是每层闭包私有的**：重复调 next 立即抛错；不调 next 则 inner 与更内层全部不执行。
  `index` 在外层闭包共享，所以链是「推进式」而非递归拼接——注销跳过靠 while 推进索引实现。

## 4. 无人订阅时的行为全景（核心问题）

![无人订阅时的派发：空转、兜底与不重放](diagrams/no-subscriber-delivery.svg)

交互版：[no-subscriber-delivery.html](diagrams/no-subscriber-delivery.html) · IR 源：[no-subscriber-delivery.architecture.json](diagrams/no-subscriber-delivery.architecture.json)

> **读图指引**：沿主链从左往右——五种派发都进 `_resolve`，钩子桶为空时扇出三种结局：
> 四种模式静默空转、waterfall 照跑兜底 inner、晚到订阅者拿不到重放。
> 下方橙色分支是零订阅也触发的 `internal/dispatch` 元事件（§4.3）。

### 4.1 五种模式的空派发结果（双版本实测一致）

| 模式 | 无订阅时的执行路径 | 返回值 | 副作用 |
|:--|:--|:--|:--|
| `emit` | 空数组 for 循环零次（events.ts:119-124） | `undefined`（void） | 无 |
| `parallel` | `Promise.allSettled([])` → 无 rejected（events.ts:108-117） | 已决议的 `Promise<void>` | 无，**不产生 AggregateError** |
| `serial` | 空数组 for-await 零次（events.ts:126-133） | 已决议的 `Promise<undefined>` | 无 |
| `bail` | 空数组 for 循环零次（events.ts:135-142） | `undefined`（无人认领） | 无 |
| `waterfall` | `hooks` 空 → `dispatch()` 首次即 `return inner()`（events.ts:148-151） | **`inner()` 的返回值** | **兜底 inner 照常执行** |

实测输出（两版逐字相同）：

```text
emit 无订阅 → undefined
bail 无订阅 → undefined
serial 无订阅 → undefined
parallel 无订阅 → undefined
waterfall 无订阅 → inner-fallback
```

**waterfall 是唯一「零订阅也有事发生」的模式**：末位参数 `inner` 是调用方给的内置行为，
不是订阅者——链为空时直接落到它（且以**无参**形式调用，拿不到业务参数）。

### 4.2 没有队列、没有重放（实测）

事件派发是同步调用链（parallel/serial 的异步也只是 await 监听器自身的 Promise），
**没有任何缓冲结构**。先 emit 后 on，晚到订阅者收不到历史：

```text
晚到订阅者收到历史 → 0 （期望 0）
```

需要「迟到也能拿到状态」的语义时，cordis 的答案不是事件重放，而是**服务**：
`ctx.provide` 的当前值随时可读（pull），`internal/service` 事件只是变更通知（push）。
事件负责「发生了什么」，服务负责「现在是什么」。

### 4.3 无人订阅 ≠ 无人知晓

`internal/dispatch` 在筛选之前触发（§3），所以**零订阅的派发尝试仍然可被全量观测**（实测）：

```text
零订阅仍被观测 → emit:nobody/home bail:nobody/home serial:nobody/home parallel:nobody/home waterfall:nobody/home
```

（`internal/quiet` 不在列表里——internal 前缀不上报。）
观测入口统计的是「尝试」，不是「投递」；要区分两者，观测器得自己再查目标事件的订阅情况。

### 4.4 工程含义

- **「必须有人处理」不能用 emit 表达**：emit 无订阅静默成功。要强制认领，用 `bail`/`serial`
  并**检查返回值是否为 `undefined`**（无人认领），由调用方决定报错或兜底。
- **「没人处理就走默认」用 waterfall**：inner 就是默认行为，零订阅自动落到它。
- **不要依赖事件做持久通知**：订阅者缺席期间的消息永久丢失；跨重启/跨装配的状态走服务或会话日志。
- **filter 全排除与无订阅不可区分**：排查「监听器没收到」时，先查 thisArg 的
  `Context.filter` 与监听器 ctx 的 realm（C04），再查注册是否发生。

## 5. 丢弃与生命周期

![监听器处置：三条路径归注销](diagrams/listener-disposal.svg)

交互版：[listener-disposal.html](diagrams/listener-disposal.html) · IR 源：[listener-disposal.lifecycle.json](diagrams/listener-disposal.lifecycle.json)

> **读图指引**：本图讲的是**监听器**的处置（不是事件的旅程，事件旅程见 §3 图）：
> 注册把钩子送进表（绿盒）；手动 dispose、fiber 卸载、once 自摘三条灰路径殊途同归，
> 汇到红色的 unregister。上游与 fork 的分叉在红盒注解里：快照是否凭 `removed` 标志跳过已注销的监听器（§5.2、§5.4）。

### 5.1 丢弃的三条路径

| 路径 | 触发 | 实现 |
|:--|:--|:--|
| 手动注销 | 调用 `on()` 返回的 dispose | `unregister(name, hook)` |
| fiber 卸载自动摘 | `fiber.dispose()` / HMR 替换 / 依赖失效 | `_unload` 清空 `_disposables` → 逐个执行注册时的清理函数 |
| `once` 自摘 | 首次被派发命中 | 包装回调里**先 `dispose()` 再执行原 listener**（events.ts:200-206） |

`unregister`（上游 events.ts:173-183）做三件事：**置 `hook.removed = true`**、从桶里 splice、
桶空则 delete。`removed` 标志不随 splice 消失——它留在快照引用的 Hook 对象上，
供进行中的派发跳过（§5.2）。fork 的 `unregister` 按 **callback 身份** `findIndex`
（fork events.ts:272-281），没有 removed 标志；`on()` 的返回类型也因此是
`() => boolean`（是否真的摘掉了）而非上游的 `Disposable<void>`。

```ts
// 上游 events.ts:173-183 —— 注销的全部实现
private unregister(name: string | symbol, hook: Hook) {
  hook.removed = true                    // 先置标志：快照里还引用着这个 Hook，派发循环凭它跳过
  const hooks = this._hooks[name]
  if (!hooks) return
  const index = hooks.indexOf(hook)      // 按 Hook 对象身份找（fork 按 callback 身份）
  if (index >= 0) {
    hooks.splice(index, 1)
    if (!hooks.length) delete this._hooks[name]   // 摘空即删，不留空桶
    return true
  }
}
```

### 5.2 派发中注销：上游跳过，fork 不跳过（实测分叉）

场景：监听器 A 在回调里注销监听器 B，C 排在 B 后。

```text
上游：emit 派发中注销 → first,last          （B 被跳过）
fork：emit 派发中注销 → first,removed-target,last （B 仍然执行）
```

机制：两版的快照都是派发时刻的新数组，splice 不影响快照本身；差别在**调用前查不查 removed**：

- 上游五种模式逐个检查：emit/parallel/bail/serial 是 `if (!hook.removed)` / `if (hook.removed) continue`
  （events.ts:111、122、129、138）；waterfall 用索引推进 `while (hooks[index]?.removed) index++`
  （events.ts:149）。**serial 跨 await 也生效**：前一个监听器异步等待期间注销的后续监听器同样被跳过
  （实测 `first,last`；测试 events.spec.ts:188-198 钉住「前序组件 dispose 子插件」场景）。
- fork 快照是裸回调，循环里没有可查的标志（fork events.ts:203-206 等），
  **派发期间被注销的监听器仍会执行本次**。

这不是疏漏而是版本基线差：上游 rc.13 起才引入 removed 标志与索引推进，
fork 基于更早的形态并有意保留回调枚举（§7）。
**写跨两版的插件时，不要假设「注销立即对本次派发生效」。**

### 5.3 派发中新增：本次不可见（两版一致，实测）

快照在 `_resolve` 产出，派发期间 `on()` 进的是原桶不是快照：

```text
派发中新增，本次命中 → 0
下一次派发命中 → 1
```

测试 events.spec.ts:177-186（四种模式）与 219-231（waterfall）钉住此行为。
别指望在监听器里注册下一个监听器来「动态接链」。

### 5.4 `once`：自摘时序与递归分叉（实测）

`once` 不是特殊注册类型，是一层包装（events.ts:200-206）：

```ts
const dispose = this.on(name, function (...args) {
  dispose()                      // 先自摘
  return listener.apply(this, args)  // 再执行
})
```

「自摘在回调之前」使回调内部递归 emit 同一事件时自己已不在桶里。但**外层派发的快照**里还有它：

- 上游：外层循环调用前查 `hook.removed` → 跳过，**只响 1 次**（实测；测试 events.spec.ts:134-147）。
  并发 serial 下同样只响 1 次（events.spec.ts:149-161）——两次派发各自快照，removed 标志兜底。
- fork：外层快照无标志可查 → 嵌套派发执行一次、外层再执行一次，**响 2 次**（实测）。

```text
上游：once 递归场景调用次数 → 1
fork：once 递归场景调用次数 → 2
```

fork 上用 `once` 且事件可能递归触发时，需要自己在回调里加幂等守卫。

### 5.5 fiber 卸载：监听器随 effect 并发回收

fiber 卸载（[fiber.ts:502-539](../../sources/cordis/packages/core/src/fiber.ts#L502)）的关键行：

```ts
// fiber.ts:513 —— 逆序启动、并发执行；顺序不保证一个 teardown 等另一个
await Promise.all(this._disposables.clear().reverse().map(async (dispose) => { ... }))
```

监听器的注销函数就在 `_disposables` 里，因此**插件卸载 = 其全部监听器自动摘除**（实测：
卸载前命中 1，卸载后 emit 命中 0）。三个推论：

- **逆序只是启动顺序**：注销并发跑，卸载进行中到达的派发可能撞上「正在摘」的监听器——
  上游靠 removed 标志兜底，fork 不兜（§5.2）。
- **重载不积累**：HMR / `update()` 触发 `_unload → _reload`，旧监听器全摘、插件体重新注册新的。
- **依赖方先撤**：`_unload` 先等所有 dependents 卸载完才清自己的 effect（fiber.ts:506-508），
   teardown 期间依赖方仍能访问本 fiber 的服务——但事件监听器不在此保护范围内，摘了就是摘了。

### 5.6 `internal/update` 的特殊路由：fiber 私有链

非 global 的 `internal/update` 监听器**不进全局桶**，构造期注册的 `internal/listener`
拦截器把它路由进 `fiber._hooks['internal/update']`（一个 `DisposableList`，
[utils.ts:8-53](../../sources/cordis/packages/core/src/utils.ts#L8)），同样包成 fiber effect
（上游 events.ts:53-68）。全局桶里只留构造期那一个 `{ global: true, prepend: true }` 的链构建器
（events.ts:70-77；实测 root 全局钩子数 = 1）：

```ts
this.on('internal/update', function (config, next) {
  const cbs = [...this._hooks['internal/update'] || []]  // this = fiber（update 以 fiber 为 thisArg）
  const _next = () => {
    const cb = cbs.shift() ?? next   // 链尽头 = restart
    return cb.call(this, config, _next)
  }
  return _next()
}, { global: true, prepend: true })
```

`fiber.update()`（[fiber.ts:557-577](../../sources/cordis/packages/core/src/fiber.ts#L557)）以
`waterfall(fiber, 'internal/update', resolved, restart)` 驱动：监听器不调 `next()` 即否决重启。
私有链的生命周期特性（测试 events.spec.ts:472-556 钉住）：

- **跨 reload 不积累**：effect 随卸载摘除，插件体重注册（473-488）。
- **可显式 dispose**（490-505）；**prepend 定序**（507-532）。
- **global 监听器不随子 fiber 重载**（534-555）——它在全局桶，挂的是注册方 fiber。
- 上游给每个私有链成员包了 `removed` 闭包（events.ts:58-65），**链进行中注销的成员被跳过**
  （测试 251-278）；fork 存裸 listener（fork events.ts:139-145），无此保护——与 §5.2 同源。

### 5.7 `internal/config` 与其余内建事件

- `internal/config`（waterfall）：配置解析链，构造期钩子调 `resolveConfig` 做 standard-schema
  校验（上游 events.ts:79-81 用 `fiber.runtime!`；fork events.ts:156-159 对 null runtime 有守卫）。
- 生命周期自身也发事件：`internal/plugin`（fiber 创建/uid 清空，fiber.ts:182、198）、
  `internal/status`（状态迁移，fiber.ts:398）、`internal/service`（服务绑定刷新，
  [reflect.ts:285-289](../../sources/cordis/packages/core/src/reflect.ts#L285)，带 filter 的定向 emit）。
  它们都是 `internal/` 前缀——**不被 `internal/dispatch` 上报**，观测框架自身生命周期要直接订阅。
- fork 多一个 `internal/commit`（emit，程序化 update 时持久化原始配置，fork events.ts:350-355）。

## 6. 观测器否决：`internal/dispatch` 里抛错 = 整次派发被拒（实测）

![观测器否决：internal/dispatch 抛错穿透整次派发](diagrams/observer-veto.svg)

交互版：[observer-veto.html](diagrams/observer-veto.html) · IR 源：[observer-veto.architecture.json](diagrams/observer-veto.architecture.json)

> **读图指引**：实线主链是派发路径；粗黑回线是观测器的 throw 穿透回调用点；
> 两条虚线指向被否决的目标监听器与 waterfall inner——两者一个都不执行。

`_resolve` 用**同步 emit** 触发元事件且不接异常，所以观测器抛错会沿 `_resolve` 穿透到原派发调用点，
**发生在任何目标监听器执行之前**：

```text
emit 被观测器否决 → observer-veto
目标监听器命中 → 0 （期望 0）
bail 同样被否决 → observer-veto
waterfall 同样被否决 → observer-veto   （inner 也不会执行）
```

这不是设计出来的 veto API，而是同步 emit 错误语义的副作用——但 DSH 把它用成了正式守卫。
实例：terminal-bash 的沙箱模式围栏
（[terminal-bash/src/index.ts:49-60](../../sources/deepseek-harness/packages/terminal/terminal-bash/src/index.ts#L49)）：

```ts
owner.ctx.on('internal/dispatch', (_mode, eventName, args) => {
  if (eventName !== 'session/event') return
  const [session, event] = args as [Session, SessionEvent]
  if (session !== owner.session || event.type !== 'sandbox/mode') return
  // ...持久终端会话未关闭时变更沙箱模式 → 直接 throw，否决该 session/event 派发
}, { global: true })
```

`global: true` 让围栏豁免一切 filter，任何 realm 的派发都拦得住。
**给插件作者的警示**：`internal/dispatch` 观测器里抛错不是「记录一条日志」，
而是会改变业务派发的成败——观测器必须自己保证不抛。

## 7. DSH fork：`dispatch()` 与逐监听器错误 containment

上游把 `dispatch()` 标了 `@deprecated`（events.ts:96-106，返回尊重 removed 的包装回调）；
fork 保留它并写明用途（fork events.ts:173-183）：
**「DSH retains callback enumeration for per-listener error containment」**。

原因：cordis 的 `emit` 有两个对「通知类事件」不友好的语义——
一个监听器同步抛错会饿死后续监听器；返回的 Promise 被丢弃（rejection 无人接）。
DSH 的 agent 通知与命令确认都是 non-vetoing 广播，于是自己取回调列表逐个兜错。
实例一：agent 事件派发（[core/agent/src/dispatch.ts:120-138](../../sources/deepseek-harness/packages/core/agent/src/dispatch.ts#L120)）：

```ts
const callbacks = ctx.events.dispatch('emit', args)  // 复用 _resolve 的 filter，拿到裸回调
for (const callback of callbacks) {
  try {
    const returned = callback(...args)
    void Promise.resolve(returned).catch(error => ctx.logger.warn(...))  // 异步 rejection 也接
  } catch (error) {
    ctx.logger.warn(...)   // 同步 throw 只影响这一个监听器
  }
}
```

实例二：`command/executed` 确认广播
（[ui-commands/service.ts:436-450](../../sources/deepseek-harness/packages/client/ui-commands/src/client/service.ts#L436)），
同形，注释明说「不让观测者改变命令准入」。
注意 fork `dispatch()` 返回 `callback.bind(thisArg)`，**无 removed 保护**——
取列表与调用之间的注销窗口由调用方自己承担（DSH 都是即取即用）。

### 两版差异汇总

| 维度 | 上游 4.0.0-rc.15 | fork 4.2.0 |
|:--|:--|:--|
| Hook 记录 | 含 `removed` 标志 | 无 |
| `_resolve` 快照 | Hook 对象数组 | 裸 callback 数组（`.map`） |
| 派发中注销 | 五种模式 + internal/update 链均跳过 | **不跳过**（实测） |
| `once` 递归 emit | 1 次 | **2 次**（实测） |
| waterfall 推进 | 索引 + `while removed` 跳过 | `shift()` 消费快照 |
| `unregister` 查找 | Hook 对象身份 | callback 身份 `findIndex` |
| `on()` 返回 | `Disposable<void>` | `() => boolean` |
| parallel 错误 | 带事件名的 `AggregateError` | 无消息的 `AggregateError`（实测 `""`） |
| `dispatch()` | deprecated，包装尊重 removed | 保留，bind 裸回调，DSH 用于兜错 |
| `internal/config` | `runtime!` 非空断言 | null 守卫 |
| `internal/commit` | 无 | 有 |
| 插件挂载 API | `ctx.use` | `ctx.plugin` |

**无订阅者的行为两版完全一致**（§4 实测逐字相同）；分叉全部集中在「派发进行中」的边界语义。

## 8. 契约清单（写插件时记住这些）

1. 无人订阅的 emit/parallel/serial/bail 静默成功；要强制处理用 bail/serial + 判 `undefined`，
   要默认行为用 waterfall inner（无参调用）。
2. 事件不缓冲不重放；迟到的状态用服务读，不用事件补。
3. 监听器随 fiber 卸载自动摘；disposed fiber 上 `on()` 抛 `INACTIVE_EFFECT`。
4. 派发中新增本次不可见；派发中注销**上游立即生效、fork 本次仍执行**——跨版插件别依赖前者。
5. `once` 自摘在回调之前；fork 上递归事件要自加幂等守卫。
6. waterfall 纯观察也必须 `return next()`，否则否决整条链（含 inner）。
7. `internal/dispatch` 观测器抛错 = 否决整次派发；观测逻辑必须自身无抛。
8. `isBailed` 是三值排除（`null`/`false`/`undefined`）：`0`、`''` 都算认领。
9. filter 全排除 ≡ 无订阅；「没收到」先查 realm 与 thisArg，再查注册。
10. 通知类广播要逐监听器兜错时，学 DSH 用 `events.dispatch()` 自管循环（fork），
    或改用 parallel 接受 AggregateError（上游）。

## 附录 A：探针与实测输出

探针为临时脚本（未纳入版本管理，下列路径相对仓库根）：`.scratch/events-nosub-probe.mjs`（§4/§5 行为）、
`.scratch/events-lifecycle-probe.mjs`（§5.5/§6 行为）。核心片段：

```js
import { Context as Up } from '../examples/C03-cordis-events-demo/node_modules/cordis/lib/index.js'
import { Context as Fork } from '../examples/D01-dsh-boot-demo/node_modules/@deepseek-ai/cordis/lib/index.js'

// 无订阅五连发
root.emit('nobody/home')                       // undefined
root.bail('nobody/home')                       // undefined
await root.serial('nobody/home')               // undefined
await root.parallel('nobody/home')             // undefined（无 AggregateError）
root.waterfall('nobody/home', 'p', () => 'inner-fallback')  // 'inner-fallback'

// 派发中注销（上游 first,last；fork first,removed-target,last）
let off
root.on('mid/remove', () => off())
off = root.on('mid/remove', () => calls.push('removed-target'))
root.on('mid/remove', () => calls.push('last'))
root.emit('mid/remove')

// 观测器否决（两版：目标监听器 0 命中）
root.on('internal/dispatch', (mode, name) => { if (name === 'vetoed') throw new Error('observer-veto') })
root.on('vetoed', () => hits.push('target'))
try { root.emit('vetoed') } catch {}           // hits.length === 0
```

复现（仓库根下运行）：`node .scratch/events-nosub-probe.mjs`（Node ≥22，两版取自示例已安装依赖，离线）。

## 附录 B：源码索引

| 主题 | 上游（sources/cordis/packages/core） | fork（sources/deepseek-harness/vendor/cordis） |
|:--|:--|:--|
| 钩子表 / Hook / 五派发 / on / once | [src/events.ts](../../sources/cordis/packages/core/src/events.ts) | [src/events.ts](../../sources/deepseek-harness/vendor/cordis/src/events.ts) |
| effect / assertActive / _unload / update | [src/fiber.ts](../../sources/cordis/packages/core/src/fiber.ts) | [src/fiber.ts](../../sources/deepseek-harness/vendor/cordis/src/fiber.ts) |
| mixin / bind / notify / filter 符号 | [src/reflect.ts](../../sources/cordis/packages/core/src/reflect.ts) | [src/reflect.ts](../../sources/deepseek-harness/vendor/cordis/src/reflect.ts) |
| DisposableList / symbols | [src/utils.ts](../../sources/cordis/packages/core/src/utils.ts) | [src/utils.ts](../../sources/deepseek-harness/vendor/cordis/src/utils.ts) |
| 行为测试（快照/注销/once/update 链） | [tests/events.spec.ts](../../sources/cordis/packages/core/tests/events.spec.ts) | — |
| 观测器否决实例 | — | [terminal-bash/src/index.ts:49](../../sources/deepseek-harness/packages/terminal/terminal-bash/src/index.ts#L49) |
| dispatch() 兜错实例 | — | [agent/src/dispatch.ts:120](../../sources/deepseek-harness/packages/core/agent/src/dispatch.ts#L120)、[ui-commands/service.ts:436](../../sources/deepseek-harness/packages/client/ui-commands/src/client/service.ts#L436) |