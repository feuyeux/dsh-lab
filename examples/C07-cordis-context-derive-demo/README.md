# C07 · Context 派生与程序化装配

「挂插件」有两条路：`cordis.yml` 交给 Include / Spec，或代码里直接 `ctx.use()`。本示例把四个插件写成**四种组件形态**（函数 / 类 / 对象 / 嵌套），让两条路径装配同一批模块，再用一份**行为快照**证明一致；另一半讲 Context 派生：`extend` 的元数据遮蔽、`intercept` 的配置拦截、`mixin` / `accessor` 如何把方法与属性并到 Context。结论都能在源码摘录与实测输出里对上。

> **先跑起来**
>
> ```bash
> cd examples/C07-cordis-context-derive-demo
> pnpm install
> pnpm start          # 打印六段派生对照 + 跑 6 条断言（pnpm test）
> ```
>
> **学完你能** —— 用 extend / intercept / mixin / accessor 四种派生改写 ctx 行为，并分清它们与 ctx.use 的关系。
> **前置** —— C01（seam）、C02（fiber 生命周期）；全程离线，不需要 key。

![C07 · 文件关系：两条装配路径、四个插件文件、一份契约](diagrams/derive-code-map.svg)

读图指引：先看第一行——`cordis.yml` 交给 Include / Spec 逐行装配 `plugins/greeter.ts`，greeter 再 import 它的契约 `src/contract.ts`；再看中间一行——`src/index.ts`（runner）import `src/assemblies.ts`，assemblies 按 recipe 四行把 greeter / audit / ticket / pipeline 逐个 `ctx.use`；最后看 runner 往右、往下取 `src/fixtures.ts` 与 `src/snapshot.ts`，同一份插件由此拍出两份可比的快照。

交互版：[derive-code-map.html](diagrams/derive-code-map.html) · IR 源：[derive-code-map.architecture.json](diagrams/derive-code-map.architecture.json)

![C07 · 两条装配路径、四种组件形态、四条派生轴](diagrams/derive-axes.svg)

交互版：[derive-axes.html](diagrams/derive-axes.html) · IR 源：[derive-axes.architecture.json](diagrams/derive-axes.architecture.json)

> 版本注记：`ctx.plugin()` 从 rc.13 起被标 `@deprecated`，替代是 `ctx.use()`；本示例只出现 `ctx.use`。 <!-- check-deprecated:allow -->
> 源码引用约定：`context.ts` / `reflect.ts` / `service.ts` / `registry.ts` / `fiber.ts` / `utils.ts` 的行号均指本仓快照 `sources/cordis/packages/core/src/`（rc.15，与本示例安装的 `cordis` 同版）；`spec` / `include` 的文件写全路径。

## 1 机制：派生是原型链，装配只有 `ctx.use` 一条路

Context 的一切派生都建在同一个方法上——`Object.create` 加若干自有属性：

```ts
// context.ts:63-71
  extend(meta = {}): this {
    const shadow = Reflect.getOwnPropertyDescriptor(this, symbols.shadow)?.value
    const self = Object.create(getTraceable(this, this))
    for (const prop of Reflect.ownKeys(meta)) {
      Object.defineProperty(self, prop, Reflect.getOwnPropertyDescriptor(meta, prop)!)
    }
    if (!shadow) return self
    return Object.assign(Object.create(self), { [symbols.shadow]: shadow })
  }
```

所以「子 context 覆盖父的同名键」不是 cordis 的语义，而是 JavaScript 的属性查找：自有属性遮蔽原型属性，父对象本身不变。`isolate`（`context.ts:73-77`）与 `intercept`（`81-85`）也只是各造一张新表、作为 meta 的一个 symbol 键挂上去，动作与上面完全同构。

四条派生轴，别混着用：

| 派生手段 | 写进哪个 symbol / 键 | 改变什么 | 不改变什么 |
|:--|:--|:--|:--|
| `ctx.extend(meta)` | 任意 meta 键（本示例用 `label`） | 派生对象上的只读元数据、`fiber` 绑定 | 服务解析、服务配置 |
| `ctx.isolate(name, label)` | `symbols.isolate` 表 | **哪个服务实例**能被解析到（同名服务可多实现） | 读者拿到的配置 |
| `ctx.intercept(name, config)` | `symbols.intercept` 表 | 读者通过 `Service.resolveIntercept()` 看到的**配置** | 服务实例、解析路径 |
| `ctx.accessor` / `ctx.mixin` | `ctx.reflect.props` | Context 上多出 getter/setter 或方法 | 上下文派生关系 |

一句话分界：**realm 决定「你看见哪个实例」，intercept 决定「你看见这个实例的哪份配置」，extend 只决定「你身上还带着哪些数据」。** `isolate` 的完整语义见 [C04 · isolate](../C04-cordis-isolate-demo/README.md)，本篇只拿它当 `extend` 的对照物。

装配侧，组件只有三种类型（`registry.ts:63-66` 的并集：Function / Constructor / Object），「嵌套」是第四种**装配方式**。`ctx.use` 的落点很短——解析组件、取（或建）runtime、建 Fiber：

```ts
// registry.ts:242-248
    const forwarded = this._forward(component)
    if (!forwarded) throw new Error('invalid component, expect function or object with an "apply" method, received ' + typeof component)
    this.ctx.fiber.assertActive()

    const [callback, target] = forwarded
    const runtime = this._internal.get(callback) ?? this._create(callback, target)
    const fiber = new Fiber(this.ctx, config, Inject.resolve(target.inject), runtime, { ...options, getStack })
```

Fiber 执行时按类型分流：类就是「构造即 apply」（`new callback(ctx, config)` 后跑 `initHooks` 与 `Service.init`），函数就是直接调用（`fiber.ts:168-177`）。`_create` 把 `'apply'` 视为「没有名字」（`registry.ts:165-168`），名字为空时 `Fiber.name` 沿父链回退到 `root`。

| 形态 | 文件 | 关键写法 | 卸载时 |
|:--|:--|:--|:--|
| 函数 | `src/plugins/ticket.ts` | `export function apply(ctx, config)`；`name` / `inject` 挂在**函数对象**上 | 函数返回后 fiber 仍在；`ctx.effect` / accessor 清理 |
| 类 | `src/plugins/greeter.ts` | `export default class extends Greeter`，构造里 `super(ctx,'greeter')` + `ctx.effect` | 构造函数注册的 effect / Service 一起撤销 |
| 对象 | `src/plugins/audit.ts` | `export default { name, inject, apply }`；顺带 `ctx.provide('audit')` 给下游排序 | 同函数形态 |
| 嵌套 | `src/plugins/pipeline.ts` | `inject: ['greeter','audit']`；`apply` 里继续 `await ctx.use(...)` 两个匿名对象插件 | 父 fiber 卸载 → 子 fiber 级联 |

两个易踩点：**函数形态的元数据必须挂在函数上**——`ctx.use(ticketApply)` 读的是 `ticketApply.inject`，不是模块的 `export const inject`，所以 `ticket.ts` 末尾要 `Object.assign(apply, { inject })`；**ESM 模块整体就是一个对象插件**——Spec 的 `unwrapExports` 先取 `default`，没有就返回命名空间对象（`spec/src/import.ts`）。

## 2 场景①：两条装配路径，同一份插件

**装配**——同一批模块写两遍：一处给 `cordis.yml`（由 Include / Spec 装配），一处给 `ctx.use`。

```yaml
# cordis.yml:4-15
- id: greeter
  name: ./src/plugins/greeter.ts   # 形态 ① 类插件：构造即挂载，提供 ctx.greeter
- id: audit
  name: ./src/plugins/audit.ts     # 形态 ② 对象插件：{ name, inject, apply }
- id: ticket
  name: ./src/plugins/ticket.ts    # 形态 ③ 函数插件：导出 apply / name / inject
  config:
    start: 0                       # 与 recipe 里 ticket 行的 config 对齐
- id: pipeline
  name: ./src/plugins/pipeline.ts  # 形态 ④ 嵌套插件：apply 里继续 ctx.use
- id: runner
  name: ./src/index.ts             # 场景驱动：拍快照、对比两条路径、演示六种派生能力
```

```ts
// src/assemblies.ts:23-28
export const recipe: Row[] = [
  { id: 'greeter', plugin: GreeterPlugin },
  { id: 'audit', plugin: AuditPlugin },
  { id: 'ticket', plugin: ticketPlugin, config: { start: 0 } },
  { id: 'pipeline', plugin: pipelinePlugin },
]
```

**驱动**——runner 先给 YAML 树拍快照，再 `new Context()` + `assemble(...)` 用 `ctx.use` 装配同一份 recipe、拍同样的快照，最后打印两个 JSON 与 `行为快照一致：true`（`src/index.ts:36-44`）。

**实测**：

```text
YAML_SNAPSHOT={"greeting":"Hello, cordis!","journal":["effect:class:1","effect:class:2","effect:function:1","effect:function:2","effect:nested:1","effect:object:1","effect:object:2","mount:class","mount:function","mount:nested","mount:nested/count","mount:nested/echo","mount:object","heard:Hello, cordis!","echo:Hello, cordis!","count:1"],"ticket":0}
PROGRAMMATIC_SNAPSHOT={"greeting":"Hello, cordis!","journal":["effect:class:1","effect:class:2","effect:function:1","effect:function:2","effect:nested:1","effect:object:1","effect:object:2","mount:class","mount:function","mount:nested","mount:nested/count","mount:nested/echo","mount:object","heard:Hello, cordis!","echo:Hello, cordis!","count:1"],"ticket":0}
   …（略）
   ctx.use 装配：4 个 fiber，greeting = Hello, cordis!
   行为快照一致：true
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 1–7 行）

**机制**——Spec 没有另一条「装配 API」：`SpecRuntime._start()` 先 `ctx.extend({ [Context.intercept]: this._intercept })`（行上的 `intercept` 配置走的也是同一张表，不是 Spec 私有机制），再在派生出来的 context 上 `registry.use(component, config, …)`——与手写 `ctx.use` 同一条路径（`spec/src/runtime.ts` 的 `_start()`）。

「一致」不能只数插件个数，所以快照取三个面：`greeting`（返回值）、`journal`（装配 / effect / 事件监听者的记录）、`ticket`（accessor 读数）。测试 ① 另外 spawn 一次真 CLI，把 `YAML_SNAPSHOT=` 那行与进程内算出的快照逐项比较（`src/index.test.ts:41-47`，核心是 `assert.deepEqual(yaml, expected)`）。`journal` 做了一步规范化：`mount:*` / `effect:*` 这类生命周期行**排序后**比较，事件行（`heard/echo/count`）保留真实派发顺序——因为 Spec 对多行的 import / apply 是并发调度的，不承诺按行号串行（`spec/src/runtime.ts`）；装配顺序不是契约，事件监听顺序才是，所以 pipeline 额外 `inject: ['audit']`，让「audit 先订阅」由依赖锁定。

**拆解：[src/plugins/ticket.ts](src/plugins/ticket.ts) 末尾那两行为什么必须有**

```ts
// src/plugins/ticket.ts:47-50（模块顶层，import 一次执行一次）
// 函数形态要求元数据挂在**函数对象**上：`ctx.use(apply)` 读的是 apply.inject。
// Include / Spec 走 ESM 模块对象（module.inject），两条路径因此看到同一组元数据。
Object.defineProperty(apply, 'name', { value: name, configurable: true })
Object.assign(apply, { inject })
```

两条路径交出去的「组件」不是同一样东西：`cordis.yml` 那行交给 Spec 的是**模块对象** `{ name, inject, apply }`；`assemblies.ts` 里 `ctx.use(ticketPlugin)` 交出去的是从模块里解构出来的**那个函数**。cordis 只从「拿到手的那个东西」上读 `name` / `inject`（无名与缺 inject 的后果见第 1 节），而模块顶层的 `export const inject` 只存在于**模块对象**上，函数身上没有，所以得手动搬这两行：

1. `Object.assign(apply, { inject })` 把 `inject` **挂到函数对象上**（`{ inject }` 是 `{ inject: inject }` 的简写，等价于 `apply.inject = inject`）。
2. `Object.defineProperty(apply, 'name', { value: name, configurable: true })` 改函数名：`fn.name` 是**只读**属性，而 ESM 模块默认是严格模式，写 `apply.name = 'ticket'` 会直接抛 `TypeError: Cannot assign to read only property 'name'`——要改只能走 `defineProperty`；`configurable: true` 是**保持**这个属性下次还能被重新定义，省略它就等于把 `name` 变成不可再配置。

**删掉会怎样**：

| 改动 | 结果 |
|:--|:--|
| 删掉 `Object.assign(apply, { inject })`（两行都删亦然） | 测试 ①④⑥ 变红：`Error: cannot get property "greeter" without inject`（ticket 不再声明依赖，读不到 greeter） |
| 只删 `Object.defineProperty(...)` | 6 条测试仍全绿，但 `ctx.use(ticketApply)` 的 fiber 名从 `ticket` 退化成 `root`——快照里没有 fiber 名，所以测试抓不到，只有日志/报错能看出差别 |

**为什么 yml 那条路径不用写这两行**：Spec 的 `unwrapExports` 把模块命名空间整体交给 `registry.use`（第 1 节已述），`name` / `inject` 本来就在那个对象上——两条路径最终读到**同一份元数据**，`cordis.yml` 与 `recipe` 里的 `ticket` 行因此能对上。

## 3 场景②：`intercept` 只改写派生 context 上的读者

**装配**——这一场没有 YAML 行：拦截是 runner 在运行中派生出来的 context，与 `cordis.yml` 无关。

**驱动**——根读者与 scope 内读者用**同一个插件**，只有后者的 context 带拦截（`src/index.ts:63-70`）：

```ts
  const base = ctx.greeter.preview('cordis')
  const seen: string[] = []
  const consumer = createConsumer('demo/consumer', seen)

  const plain = await ctx.use(consumer)
  const scope = ctx.intercept('greeter', { salutation: '你好', punctuation: '。' })
  const intercepted = await scope.use(consumer)
  const whileMounted = ctx.greeter.preview('cordis')
```

**实测**：

```text
② intercept：只改写派生 context 上的读者
   root 读者          = Hello, cordis!
   …（略）
   scope 卸载后       = Hello, cordis!
   观察顺序           = ["Hello, cordis!","你好, cordis。"]
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 9–14 行）

**机制**——`ctx.intercept(name, config)` 只写 `symbols.intercept` 表，不改服务实例，也不会全局生效；**服务必须主动读取**，入口是 `Service.resolveIntercept()`（`service.ts:57-70`）：

```ts
// service.ts:58-66（循环体；外侧是 values 数组与 merge 调用）
    const values: T[] = []
    let intercept = this.ctx[Context.intercept]
    while (this.name in intercept) {
      if (Object.hasOwn(intercept, this.name)) {
        values.unshift(intercept[this.name])
      }
      intercept = Object.getPrototypeOf(intercept)
    }
    const value = locate((this as any)[symbols.caller] ?? this.ctx, this.name)?.fiber?.inject[this.name]
```

三个细节：**从外到内逐层合并，内层赢**（`values.unshift` 让外层先入数组，`Object.assign` 后者覆盖前者；自定义合并覆写 `[Service.mergeIntercept]`，`service.ts:53-55`）；**「读者是谁」由 `symbols.caller` 决定**（服务方法经 traceable proxy 调用时 `this.ctx` 是 use-site、`symbols.caller` 是 def-site；`locate` 用 def-site 解析服务、用 use-site 读拦截链，`reflect.ts:103-122`、`utils.ts:177-232`）。另有个同名概念要分清：`symbols.shadow`（`utils.ts:63`）不是元数据遮蔽，而是「服务定义点 / 使用点」的配对——`createShadow` 把 def-site 塞进一个派生 context（`utils.ts:157-163`），`createTraceable` 再让 `this.ctx` 返回 use-site（`utils.ts:177-232`）；`ctx.intercept` 能读到「读者自己的」拦截值，靠的正是这条链路。

合并优先级从低到高：**内置默认值 < 插件 config < `inject` 声明 < 外层 intercept < 内层 intercept**。测试 ② 挂齐五类读者（根、带 inject、两个互不干扰的派生 context、一条两层拦截链），断言序列正好是 `Hello` → `Hey`（inject）→ `Hola`（拦截压过 inject）→ `Salut`（另一 context）→ `Inner`。**「卸载后还原」**只发生在派生 context 上：`ctx.intercept` 不改根服务的字段，dispose 掉那批 fiber，根读到的始终是默认值。

## 4 场景③：`extend` 的元数据遮蔽

**装配**——同样没有 YAML 行：三个 context 在 runner 里当场派生，`label` 是它们的元数据。

**驱动**——父 / 子 / 孙各派生一层，再往 child 上挂插件读它看到的 `label`（`src/index.ts:89-92`）：

```ts
  const parent = ctx.extend({ label: { topic: 'parent', depth: 1 } })
  const child = parent.extend({ label: { topic: 'child', depth: 2 } })
  const grandchild = child.extend({})
```

**实测**：

```text
③ extend：元数据遮蔽（子覆盖 inherits 的同名键）
   parent.label      = {"topic":"parent","depth":1}
   child.label       = {"topic":"child","depth":2}
   grandchild.label  = {"topic":"child","depth":2}（未覆盖，继承 child）
   child 上插件读到的 = {"topic":"child","depth":2}
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 16–20 行）

**机制**——`extend` 把 meta 的**自有属性描述符**原样定义到派生对象上：子写同名键 = 自有属性遮蔽父；父一点没变；孙不写 = 沿原型链拿到子的值；`delete child.label` 之后查找退回父的值——这证明它是遮蔽，不是覆盖写（测试 ③ 断言了这三条，还断言 root 上读到 `undefined`）。`extend` 还有个不显眼的行为：当前 context 带 `symbols.shadow`（服务 def-site）时，派生对象会继续把它挂回去（`context.ts:64-70`），保证从服务方法内部派生的 context 仍按定义点解析服务。

## 5 场景④⑤：`accessor` 加自定义属性、`mixin` 把服务方法并到 Context

**一句话先立住**：`accessor` 让 `ctx.<名字>` 变成一对 getter / setter（值存在插件自己的闭包里）；`mixin` 是它的**批量版**——把某个**服务**的若干字段 / 方法并到 Context 上，于是 `ctx.next()` 等价于 `ctx.counter.next()`。

**装配**——④ 是 ticket 行（函数形态）：它在 `apply` 里 `ctx.accessor('ticket', { get, set })`，get 读闭包变量 `current`、set 写回（[src/plugins/ticket.ts](src/plugins/ticket.ts)）。

⑤ 是 [src/fixtures.ts](src/fixtures.ts) 里的两样东西：

```ts
// src/fixtures.ts:33-49
export class Counter extends Service {
  value = 0
  next() { return ++this.value }
  constructor(ctx: Context) { super(ctx, 'counter') }
}

/** 在一个 fiber 里提供 Counter，并把 next / value 并到 Context。 */
export function mountCounter(ctx: Context) {
  new Counter(ctx)                        // ① 注册服务：之后 ctx.counter 可解析
  ctx.mixin('counter', ['next', 'value']) // ② 把该服务的 next / value 并到 ctx 上
}
```

`Counter` 就是最普通的服务（一个字段 + 一个方法）。

**驱动**——④ 读 `ctx.ticket`、写 7、再读（`src/index.ts` 的 `demoTicket()`）；⑤ 在**新的根 context** 上 `root.use(mountCounter)`，连调两次再卸载（`src/index.ts` 的 `demoMixin()`）：

```ts
  const root = new Context()
  const fiber = await root.use(mountCounter)
  const first = root.next()
  const second = root.next()
  await fiber.dispose()
```

**实测**：

```text
④ accessor：Context 上的 getter / setter
   ctx.ticket 初值 = 0，写入 7 后 = 7

⑤ mixin：把服务方法并到 Context
   ctx.next() 两次 = 1 → 2，ctx.value = 2
   插件卸载后 ctx.next = undefined
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 22–27 行）

**机制（④ accessor）**——两者都注册在 `ReflectService` 上、都用 `ctx.fiber.effect` 声明，因此天然可逆：`accessor` 登记一种新的属性种类，撤销时从 `reflect.props` 删掉（`reflect.ts:292-300`）；Proxy 的 get / set 陷阱先查 `reflect.props[prop]`，命中就走 getter / setter、不再走服务解析（`reflect.ts:126-181`）。所以 `ctx.ticket` 读写的是插件闭包里的变量，卸载后回到 `undefined`（测试 ④）。

**`mixin` 到底在做什么**：`ctx.mixin(source, keys)` 的 `source` 是**服务名**（这里是 `'counter'`），`keys` 是「这个服务上要并出去的键」。它不复制任何东西，只做一件事——**给每个键登记一个 accessor**：

```ts
// reflect.ts:311-337（节选）
  mixin(source: any, mixins: string[] | Dict<string>) {
    return this.ctx.fiber.effect(function* () {
      const entries = Array.isArray(mixins) ? mixins.map(key => [key, key]) : Object.entries(mixins)
      const getTarget = (ctx: Context, error: Error) => ctx[source]        // ① 现场解析服务
      for (const [key, value] of entries) {
        yield self.accessor(value, {                                       // ② 每个键一个 accessor
          get(receiver, error) {
            const service = getTarget(this, error)
            if (isNullable(service)) return service
            const mixin = receiver ? withProps(receiver, service) : service   // ③ 取用者 + 服务合成 this
            const value = Reflect.get(service, key, mixin)
            if (typeof value !== 'function') return value
            return value.bind(mixin ?? service)                            // ④ 方法绑定到这个 this
```

拆成三步就是它的原理：

1. **与 ④ 同一个机制**：`mixin` 里没有一句 `Object.assign(ctx, service)`，只是循环调 `self.accessor(...)`——登记进 `reflect.props`、卸载即删（`reflect.ts:292-300`），读 `ctx.next` 时 get 陷阱命中 accessor **每次访问现算**（`reflect.ts:126-141`），属性并没有真的挂到对象上，只是 getter / setter 由框架生成。
2. **每次访问都重新解析服务**：`getTarget` 里的 `ctx[source]` 走正常服务解析（`isolate` / `intercept` / `inject` 规则照旧）。服务换了实现（HMR、另一个 provider），`ctx.next()` 自动跟到新实例——**没有缓存，也就没有陈旧引用**。
3. **方法的 `this` 是「服务 + 取用者」**：`withProps(receiver, service)` 用 Proxy 把两者叠起来（服务上有的键走服务，服务没有的键落到取用者），再 `Reflect.get` / `bind`。所以 `root.next()` 里 `this.value` 读的确实是 `Counter` 实例的字段，`++this.value` 也写回那个实例。

**为什么需要它（用途）**：

- **cordis 自己就在用**：`ctx.on / ctx.emit`（来自 `mixin('events', …)`）、`ctx.use`（`mixin('registry', …)`）、`ctx.get`（`mixin('reflect', …)`）、`ctx.effect`（`mixin('fiber', …)`）——全是同一种调用的产物（`reflect.ts:202-205`），`ctx.std` 这种命名空间则是 `accessor` + `namespace()`（`reflect.ts:302-309`）。换句话说**你天天写的 `ctx.on(...)` 本身就是 mixin**——没有它，插件都得写成 `ctx.events.on(...)`、`ctx.registry.use(...)`。
- **插件作者给 Context 加「方言」**：把服务的常用方法并上去，业务代码写 `ctx.next()` / `ctx.http.get(...)`，而不是 `ctx.counter.next()`；服务换实现时调用点一行都不用改。

**它不是**（三条常见误会）：

- 不是继承：`ctx instanceof Counter` 为 `false`，`Counter.prototype` 也没进 Context 的原型链；
- 不是「把服务字段拷到 Context 上」（`Object.assign(ctx, service)` 那类）：那样拿到的是一份快照值，方法还留在服务原型上、`this` 也对不上；mixin 留下的是**「每次访问去哪儿找服务」的规则**，值始终在服务实例里；
- 不替代 `inject`：mixin 只决定「属性怎么读」，**依赖声明仍然要写**。⑤ 特意放在没有 fiber 的 `new Context()` 上就是为了避开这条：root 没有 fiber，读 `ctx.counter` 不做 inject 检查；若放在插件 fiber 里，调用 `ctx.next()` 的插件必须自己 `inject: ['counter']`，否则报 `cannot get property "counter" without inject`（见 [C01 · seam：访问必须有声明](../C01-cordis-seam-demo/README.md#访问必须有声明proxy-get-陷阱)）。

**④ 与 ⑤ 一表对照**：

| | ④ `accessor('ticket', …)` | ⑤ `mixin('counter', ['next','value'])` |
|:--|:--|:--|
| 登记什么 | 一个自定义属性 | 一个服务的两个键 |
| getter / setter 谁写 | 插件自己写（读闭包 / 写回闭包） | 框架生成（都指向服务实例） |
| 值存在哪 | 插件闭包变量 `current` | 服务实例（`Counter.value`） |
| 卸载时 | `reflect.props.ticket` 删除 → `undefined` | 两个 accessor + 服务一起撤销 → `undefined` |

## 6 场景⑥：卸载——同一 fiber 内逆序，父卸级联子

**装配**——用的是场景①里程序化装配出的那四个 fiber（YAML 那棵树不参与本场）。

**驱动**——倒序逐个 dispose，再取快照之后新增的 journal 行（`src/index.ts:145-150`）：

```ts
  const greeter = ctx.get('greeter')!
  const atMount = greeter.journal.length
  for (const fiber of [...fibers].reverse()) {
    await fiber.dispose()
  }
  const cleanup = greeter.journal.slice(atMount)
```

**实测**：

```text
⑥ 四种插件形态卸载，effect 逆序回收
   快照之后新增的行（全是 cleanup）：
   …（略）
     cleanup:class:1
   ctx.get('greeter') = undefined
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 29–40 行）

**机制**——同一个 fiber 内 effect 按注册逆序回收（`DisposableList` 的 LIFO，展开见 [C02 · fiber](../C02-cordis-fiber-demo/README.md)）：所以 `class:2` 在 `class:1` 前、`object:2` 在 `object:1` 前。嵌套形态的子 fiber 卸载是异步的：先完成父 fiber 的 effect 清理（`cleanup:nested:1`），再按「后挂先卸」处理两个子插件（`count` 在 `echo` 前）——这些顺序由测试 ⑥ 锁死，不是编排出来的打印顺序。`ctx.get('greeter') = undefined` 说明四种形态都卸载后，服务 provision 与 accessor 一起消失；`greeter` 这个名字仍留在 `reflect.props`（记录过属性种类），但没有 impl。

## 7 运行

前置条件：Node ≥ 22.18 或 Bun ≥ 1.4.4，pnpm 安装依赖。cordis 直接跑 TypeScript，没有构建步骤。

```bash
cd examples/C07-cordis-context-derive-demo
pnpm install
pnpm start              # cordis CLI 读 cordis.yml（Node）：打印快照与 ①～⑥
pnpm run start:bun      # Bun 直接跑 cordis 的 bin.js：正文逐行一致（仅首行命令回显不同）
pnpm run typecheck      # tsc --noEmit，无输出即通过
pnpm test               # node --test：六组断言
pnpm run test:bun       # bun test：同一组断言
```

`pnpm start` 的完整输出 = 第 2～6 节的六段实测（段间一个空行）+ 末行「演示结束」——快照两行、①～⑥ 与收尾都已在上面逐字给出，这里不重贴。CLI 在 `run()` 末尾主动 `process.exit(0)`（cordis CLI 的文件 watch 会保持进程存活，见 [src/index.ts](src/index.ts) 末尾），不是靠事件循环自然排空。

`pnpm test`（六组断言；耗时逐次变化，下面按行去掉了 ms 与 `duration_ms`，其余逐字）：

```text
✔ ① 同一份插件：ctx.use 装配与 cordis.yml 装配行为一致
✔ ② intercept 改写别的插件看到的值，卸载后还原
✔ ③ ctx.extend 的元数据遮蔽：子覆盖父，父不受影响
✔ ④ accessor 提供 getter / setter，并随插件 fiber 撤销
✔ ⑤ mixin 把服务方法并到 Context，卸载后消失
✔ ⑥ 四种插件形态都能卸载，同一 fiber 的 effect 逆序回收
ℹ pass 6
ℹ fail 0
```

`pnpm run test:bun` 跑同一组断言：`6 pass / 0 fail`。`pnpm run typecheck` 无输出、退出码 0。本目录锁定的版本：`cordis 4.0.0-rc.15` · `@cordisjs/spec 1.0.0-rc.0` · `@cordisjs/include 2.0.0-rc.2` · `@cordisjs/fs 2.0.0-rc.2` · `@cordisjs/fs-node 1.0.0-rc.0` · `typescript 7.0.2`。


（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）
## 8 文件与验证

```text
C07-cordis-context-derive-demo/
├── package.json / tsconfig.json / pnpm-workspace.yaml   # 脚本、strict + noEmit、pnpm 11 设置
├── cordis.yml            # YAML 装配路径（CLI 唯一入口）：四个插件行 + runner
├── diagrams/             # 示意图三件套（IR + SVG + HTML）：derive-code-map（文件关系）、derive-axes（原理图）
├── src/
│   ├── contract.ts       # Greeter 服务 + Context / Events 类型增强
│   ├── assemblies.ts     # recipe：与 cordis.yml 一一对应的 ctx.use 装配
│   ├── snapshot.ts       # 与装配路径无关的行为快照
│   ├── fixtures.ts       # runner 与测试共用的探针（consumer / Counter / mixin）
│   ├── index.ts          # runner 插件，打印 ①～⑥
│   ├── index.test.ts     # node:test 六组断言
│   └── plugins/          # greeter（类）｜audit（对象）｜ticket（函数 + accessor）｜pipeline（嵌套）
```

断言怎么反向变红：

| 改坏的行为 | 变红的测试 | 失败点 |
|:--|:--|:--|
| `cordis.yml` 的 `ticket.config.start` 改成 `1` | ① | YAML 快照的 `ticket=1` vs 程序化 `ticket=0` |
| `Greeter.config()` 去掉 `this[Service.resolveIntercept]()` | ② | 拦截读者读到 `Hello` 而非 `Hola` |
| 测试 ③ 的 child 改成与 parent 同值 | ③ | `child.label` 断言失败 |
| 把 `ctx.accessor('ticket', …)` 换成空 effect | ④ | `root.ticket` 为 `undefined` |
| `fixtures.mountCounter` 删掉 `ctx.mixin(...)` | ⑤ | `root.next` 不是函数 |
| ticket 的 `cleanup:function:1` 改成 `:2` | ⑥ | cleanup 顺序断言失败 |

## 9 延伸阅读

派生与装配的上游源码：[Context 与 Reflect Proxy](../../sources/cordis/packages/core/src/context.ts)（`extend` / `isolate` / `intercept` 的原型链写法）与 [registry.ts](../../sources/cordis/packages/core/src/registry.ts)（`ctx.use` 接受的三种组件类型）。

## 10 本篇不覆盖

- **`isolate` 命名 realm 的完整语义**（同名服务多实现、realm 切换、事件可见性）：见 [C04 · isolate](../C04-cordis-isolate-demo/README.md)。本篇只用它当 `extend` 的对照物。
- **服务 shadow / traceable 的完整行为**（def-site 与 use-site、`symbols.caller`、`Service.tracker`）：本篇只讲 `ctx.intercept` 依赖的那一段，逐条展开见 `utils.ts:126-232` 与 [C04](../C04-cordis-isolate-demo/README.md)、[D17 · scope](../D17-dsh-scope-demo/README.md)。
- **`Service.init` / `static inject` / `@Inject()` / `resolveConfig`（schemastery）**：本示例的类插件只用到构造即注册；这几个口子不在本篇范围内。
- **Spec 配置树后半与 HMR 重载**（`group`、`disabled`、运行时 patch、`include` 子树、`applyPatches`、`!!js`；`registry.replace`、epoch 级联、回滚）：[C05 · spec](../C05-cordis-loader-demo/README.md)、[C08 · include/patches](../C08-cordis-include-patches-demo/README.md)、[C06 · HMR](../C06-cordis-hmr-demo/README.md)。
- **`ctx.plugin()` 兼容别名的运行时行为**：不演示；源码与装配只用 `ctx.use`。 <!-- check-deprecated:allow -->
- **五种事件派发**（`emit` / `parallel` / `serial` / `bail` / `waterfall`）：见 [C03 · events](../C03-cordis-events-demo/README.md)。

## 11 小结

1. **先分清派生轴**：`extend` 带数据，`isolate` 换服务实例，`intercept` 换读者看到的配置；`accessor` / `mixin` 改的是 Context 的属性种类，不是派生关系。
2. **程序化装配就是 `ctx.use(component, config)`**：函数、类、对象三种组件 + 嵌套装配；函数形态记得把 `name` / `inject` 挂到函数对象上。
3. **YAML 与代码同路**：Spec 也走 `registry.use`，还额外用 `ctx.extend({ [Context.intercept] })` 带上行级拦截；两条路径用同一份行为快照对齐，漂移就变红。
4. **拦截要服务配合**：`ctx.intercept` 只写 context 表，`Service.resolveIntercept()` 才把它合并进配置；优先级是「默认值 < 插件 config < inject < 外层拦截 < 内层拦截」，卸载派生 context 上的 fiber 即恢复。

上一篇：[C06 · Cordis 的 HMR 示例](../C06-cordis-hmr-demo/README.md) ｜ 下一篇：[C08 · include 与 patches：两个清单文件，父清单覆盖子清单](../C08-cordis-include-patches-demo/README.md)
