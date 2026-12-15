# C01 · Cordis 的 seam 示例

本示例演示如何开发一条 seam：示例 `greeter` 涵盖 cordis 里四种角色——定义服务者、提供服务者、使用服务者（服务型 consumer）、记录事件者（事件型 consumer）。两侧只共享一份「只有词汇、没有实现」的定义，激活与卸载交给框架调度；装配全部写在 `cordis.yml` 里，runner 与业务插件里没有一处 `ctx.use()`。

词汇表：

- **插件**：带可选 `inject` / `name` / `apply(ctx)` 的函数或对象（ESM 导出整体就是一个插件），可提供服务、消费服务、监听事件或只产生副作用——本示例的 consumer、audit、runner 都不实现 [Service](../../sources/cordis/packages/core/src/service.ts)。
- **上下文**：服务的容器（[context.ts](../../sources/cordis/packages/core/src/context.ts)）；一个 Service 占据稳定的 `ctx.<key>`，其他插件按 key 查找，而非导入实现。
- **inject**：声明服务依赖；插件等依赖就绪才启动，加载顺序由依赖表达，不手工编排启动序列。
- **事件**：类型化通信（[events.ts](../../sources/cordis/packages/core/src/events.ts)），以 `emit` / `waterfall` / `parallel` / `serial` / `bail` 分发（本篇只用 `emit`，五种对照见 [C03 篇](../C03-cordis-events-demo/README.md)）。
- **注册**：可逆的副作用（[fiber.ts](../../sources/cordis/packages/core/src/fiber.ts)）——`ctx.effect()` / `ctx.on()` 安装的东西，reload 和 teardown 时按预期撤销。

![C01 · cordis seam 示例的代码逻辑：清单 → seam 契约 → provider / consumer](diagrams/seam-code-map.svg)

交互版：[seam-code-map.html](diagrams/seam-code-map.html) · IR 源：[seam-code-map.architecture.json](diagrams/seam-code-map.architecture.json)

读图指引：先看上面一行——`cordis.yml` 把清单交给 `@cordisjs/include`，runner 只按 id 拿 Spec；再看中列——`seam.ts` 是契约，`provider-en` 实现它、`consumer` 调它；最后看右下——`provider-en` 与另一实现 `provider-pirate` 都向 `audit` 广播（后者在 yml 里是 disabled）。

> **先跑起来**
>
> ```bash
> cd examples/C01-cordis-seam-demo
> pnpm install
> pnpm start          # 打印 ①～⑤ 五段：seam 自动激活 → 访问拦截 → 事件广播 → 卸载方向 → 换实现原地复活
> ```
>
> **学完你能** —— 写出一条自己的 seam：定契约、写 provider、写 consumer、配好清单，并判断某个需求该走服务注入还是事件订阅。
> **前置** —— 本系列第一篇，无前置依赖；全程离线，不需要 key。

## 1 机制：插件不直接 import，两侧只依赖一份定义

两个插件直接 import 彼此，有三个麻烦：**换不了实现**（调用方咬死具体类）；**启动顺序写死**（顺序一错就是 undefined）；**卸载顺序靠自觉**（服务先销毁、使用方还在跑，是最难查的空指针）。

seam 的解法（依赖倒置 DIP）：把「提供能力」和「消费能力」拆开——provider 实现定义，consumer 声明需要它，谁在什么时机被激活、被卸载，交给框架调度。这条缝在 Harness 里被称为 capability seam（文件系统、凭据、附件都各自有这样一条接缝），但它本身没有任何框架魔法，四个角色、两个 API 就够。

![seam 的四个角色](diagrams/seam-roles.svg)

交互版：[seam-roles.html](diagrams/seam-roles.html) · IR 源：[seam-roles.architecture.json](diagrams/seam-roles.architecture.json)

读图指引：上面是契约 `seam.ts`，下面三个角色各自接到它——`provider-en.ts` 实现、`consumer.ts` 依赖、`audit.ts` 只订阅事件；横向那条 `ctx.greeter` 是运行期由框架连的，不是 import。

- 契约：服务名 greeter 两侧逐字一致；`declare module 'cordis'` 同时给出 ctx 与事件类型；事件载荷 GreetEvent 也是契约的一部分。
- 运行时由 cordis 连接：服务挂在 provider 的 fiber 上；inject 未满足时 consumer 停在 PENDING；卸载先撤 consumer，再注销服务；audit 这类事件型 consumer 不随 provider 重启而重启。

定义文件回答三个问题：服务叫什么、提供什么能力、会广播哪些事实——除此之外一行实现都不该有。[src/seam.ts](src/seam.ts) 全文就是这条契约：

```ts
import { Service } from 'cordis'
import type { Context } from 'cordis'

/** `greeter/greet` 事件携带的数据：一次问候已经发生 */
export interface GreetEvent {
  provider: string   // 是哪个 provider 说的
  name: string       // 说给谁听
  text: string       // 具体说了什么
}

export abstract class Greeter extends Service {
  constructor(ctx: Context) {
    // 第二个参数就是服务名：构造即注册，注册在 provider 插件的 fiber 上
    super(ctx, 'greeter')
  }

  /** seam 承诺的能力：provider 必须实现，consumer 只依赖它 */
  abstract greet(name: string): string
}

declare module 'cordis' {
  interface Context {
    greeter: Greeter
  }
  interface Events {
    /** 接缝上的广播：任何 provider 说出一句问候时触发 */
    'greeter/greet'(this: Context, event: GreetEvent): void
  }
}
```

三个细节：**服务名是契约的一部分**——`super(ctx, 'greeter')` 与 `inject: ['greeter']` 必须逐字一致，改名即破坏性变更；**类型靠模块增强共享**——写错属性名编译期就报错；**事件也是契约**——`greeter/` 命名空间避免撞名，载荷由 `GreetEvent` 固定，改载荷等于改 API，改字段名时所有监听者静默收到 `undefined`（类型检查挡住大部分，跨包跨仓库靠版本号与变更记录兜底）。

> 源码口径：本篇机制段的代码摘录摘自 fork 快照 `sources/deepseek-harness/vendor/cordis/src`（DSH 内置 4.2.0，行号只对 fork 成立）；本示例实际运行上游 `cordis` 4.0.0-rc.15，机制相同、排版与行号不同，按上游核对从 [fiber.ts](../../sources/cordis/packages/core/src/fiber.ts)、[context.ts](../../sources/cordis/packages/core/src/context.ts)、[service.ts](../../sources/cordis/packages/core/src/service.ts) 按符号名找。fork 与上游另有两处命名差：`ctx.plugin` → `ctx.use`、HMR 服务键 `hmr` → `std:hmr`（见 [C06](../C06-cordis-hmr-demo/README.md)、[C07](../C07-cordis-context-derive-demo/README.md)）。

## 2 场景①②：声明决定激活，也决定访问

**装配**——全部写在 `cordis.yml`（consumer 声明在 provider 前面也没关系：inject 未满足就等着，服务一出现自动激活；等待期间 `apply()` 从未被调用，没有「半初始化」中间态）。provider 侧（[src/provider-en.ts](src/provider-en.ts)）只做两件事：`export const provide = ['greeter']`（可选元数据，供 Spec / 静态分析使用）声明提供什么，`new EnglishGreeter(ctx)`（构造 Service 就是注册）完成注册，外加一行 `ctx.effect(() => () => console.log('[provider-en] 卸载，ctx.greeter 随即消失'))` 卸载日志——effect 的返回值是清理函数，fiber 销毁时逆序执行：

```yaml
# 插件与装配分离：换实现只改这个文件，src 里的代码不用动
- id: audit
  name: ./src/audit.ts        # 事件型 consumer：只监听 greeter/greet
- id: consumer
  name: ./src/consumer.ts     # 服务型 consumer：inject 未满足时会等待
- id: provider-en
  name: ./src/provider-en.ts  # provider：注册 ctx.greeter 并广播事件
- id: provider-pirate
  name: ./src/provider-pirate.ts  # 另一个 provider：先声明为禁用，运行时再启用
  disabled: true
- id: runner
  name: ./src/index.ts        # 场景驱动：不挂插件，只对上面的行做运行时开关
```

**驱动**——①没有动作：装载清单本身就是驱动，runner 只 `await include.settle()` 等整棵树就位（[src/index.ts](src/index.ts)）；②直接读 `ctx.greeter`，接住那句报错：

```ts
  console.log('② 没声明 inject 的插件直接读 ctx.greeter（本 runner 没有 inject greeter）')
  try {
    ;(ctx as any).greeter
  } catch (error) {
    console.log('   结果：' + (error as Error).message + '\n')
  }
```

**实测**：

```text
[audit] 开始监听 greeter/greet（此刻还没有任何 provider）
[provider-en] 注册 ctx.greeter
   …（略）
② 没声明 inject 的插件直接读 ctx.greeter（本 runner 没有 inject greeter）
   结果：cannot get property "greeter" without inject
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 1–10 行）

**机制（构造即注册：Service 构造函数只干一件事）**——`new EnglishGreeter(ctx)` 之所以等于注册，是因为 `Service` 构造函数末尾直接调用了 `ctx.reflect.provide`（`service.ts:53-57`）：

```ts
    self.ctx = ctx
    self.name = name
    self.ctx.reflect.provide(name, self, this[symbols.check])
```

`provide` 把服务实例包装成一条 `Impl` 记录，存进以 isolate symbol 为键的全局表，并挂到当前 fiber 的 `provisions` 上（`reflect.ts:302-307`）：

```ts
      const impl: Impl = { uid: ++this._implCounter, name, value, ctx: this.ctx, check, isolate: key, dependents: new Set() }
      if (this.store[key]) {
        throw new Error(`service "${name}" has been registered at <${this.store[key].ctx.fiber.name}>`)
      }
      this.store[key] = impl
      this.ctx.fiber.provisions.add(impl)
```

「同一隔离域里同名服务第二个 provider 直接抛错」就是中间三行；两套实现要共存（多语言、多租户）用 `ctx.isolate('greeter')` 划命名空间，见 [C04 篇](../C04-cordis-isolate-demo/README.md)。而 `provide` 整体包在 `ctx.fiber.effect(() => …)` 里（`reflect.ts:292`）——注册本身可逆，fiber 卸载时自动执行注销函数（Java 类比：`@Bean` 返回对象的同时，容器把 BeanDefinition 和销毁回调一起登记了）。consumer 为什么「自动激活」：由 epoch 指纹驱动，见第 5 节。

### 访问必须有声明：Proxy get 陷阱

**机制**——每个 ctx 都是 Proxy。读 `ctx.greeter` 落进 get 陷阱：先构造好那句著名的错误，再沿 fiber 父链查找（`reflect.ts:152-179`）：

```ts
      const error = new Error(`cannot get property "${prop}" without inject`)
          const key = defSite[symbols.isolate][prop]
          let fiber = defSite.fiber
          while (true) {
            let impl = fiber.committed?.[prop]
            if (impl) return getTraceable(ctx, impl.value)
            if (!fiber.runtime) throw error
            if (fiber.parent[symbols.isolate][prop] !== key) throw error
            fiber = fiber.parent.fiber
          }
```

第 ② 步的报错就是走到 `if (!fiber.runtime) throw error`：runner 没声明 inject，查找链上也没有匹配的服务；类型层面同样挡住——`ctx.greeter` 的类型只来自 seam 的声明。每层 fiber 先取 `committed`，再扫自己的 `provisions` 找「同名且同键」的实现（`reflect.ts:168-170`）；声明的依赖若在停摆的上下文里访问，读到的是另一句 `cannot get required service "greeter" in inactive context`（`reflect.ts:172-175`）。`committed` 是 fiber 加载时冻结的依赖快照（`fiber.ts:682`），卸载过程中服务引用不会中途变脸。

## 3 场景③：换一个调用方，事件照样广播

**装配**不变；**驱动**——root 侧直接调服务：`ctx.get('greeter')!.greet('root')`（[src/index.ts](src/index.ts)）。事件的源头是 provider 动作里的 `this.ctx.emit('greeter/greet', { provider: 'provider-en', name, text })`（[src/provider-en.ts](src/provider-en.ts)）。

**实测**：

```text
③ 换一个调用方（root 侧 ctx.get 直接调用服务）：事件照样广播
[audit] 记录：provider-en 对 root 说了「Hello, root!」
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 13–14 行）

**机制（事件穿过一切：emit 是裸循环，监听器是 effect）**——`emit` 不检查有没有监听者、不接异常，就是一个同步遍历（`events.ts:203-206`）：

```ts
  emit(...args: any[]) {
    const [thisArg, callbacks] = this._resolve('emit', args)
    for (const callback of callbacks) Reflect.apply(callback, thisArg, args)
  }
```

而 `ctx.on` 的注册走 `ctx.fiber.effect`，返回值是注销函数（`events.ts:265-269`）：

```ts
    return this.ctx.fiber.effect(() => {
      const hooks = this._hooks[name] ??= []
      hooks[method]({ ctx: this.ctx, callback, ...options })
      return () => this.unregister(name, callback)
    }, label)
```

动作发生的那一刻同步派发，既不等返回值也不查监听者——没人听，事件就安静地过去。audit 的监听器挂在 audit 自己的 fiber 上，provider 换实现对它毫无影响。

## 4 场景④：禁用 provider 行，卸载有方向

**装配**不变（provider-pirate 行仍为禁用）；**驱动**——禁用 provider-en 行：`await row(ctx, 'provider-en').update({ ...config, disabled: true })` 后 `await include.settle()` 等树稳定（[src/index.ts](src/index.ts)）。

**实测**：

```text
④ 禁用 provider-en 行：entry.update({ disabled: true })
[consumer] 卸载
   …（略）
   结果：provider 卸载时先卸载依赖它的 consumer，再注销服务；audit 不受影响
   ctx.get("greeter") = undefined 
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 15–20 行）

**机制（卸载有方向：dependents 握手）**——「先卸 consumer 再注销服务」不是调度巧合，而是显式握手：consumer 加载时把自己登记进每个依赖 impl 的 `dependents` 集合（`fiber.ts:682-686`）；provider 卸载时先等这个集合清空——`while ([...this.provisions].some(impl => impl.dependents.size))` 里等一个 `_release` Promise（`fiber.ts:716-718`）；consumer 卸载完成后把自己摘掉，最后一个离开的 `impl.release?.()` 唤醒等待中的 provider（`fiber.ts:732-736`）。所以 consumer 的清理代码运行时服务一定还活着——provider 被堵在 while 里（Java 类比：引用计数 + CountDownLatch，计数归零才放行销毁）。consumer 回 PENDING 而非销毁，则是 epoch 指纹失效，见下一节。

## 5 场景⑤：换一个 provider，consumer 原地复活

**装配**——启用清单里的另一个 provider 行（同一 seam 的第二个实现）：

```yaml
- id: provider-pirate
  name: ./src/provider-pirate.ts  # 另一个 provider：先声明为禁用，运行时再启用
  disabled: true
```

**驱动**——`await row(ctx, 'provider-pirate').update({ disabled: false })` 启用这一行，演示完 `await row(ctx, 'provider-pirate').dispose()`（[src/index.ts](src/index.ts)）。

**实测**：

```text
⑤ 启用 provider-pirate 行（yml 里声明为 disabled: true）：consumer 的代码一行没改
[provider-pirate] 注册 ctx.greeter
   …（略）
[provider-pirate] 卸载，ctx.greeter 随即消失
演示结束
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 22–31 行）

**机制（PENDING 是算出来的：epoch 指纹）**——fiber 的状态不是被随手赋值的字段，而是每次现算：uid 为 null → DISPOSED，有 error → FAILED，epoch 非 INACTIVE → ACTIVE，否则 PENDING（`fiber.ts:580-585`）。关键在 epoch：`_refresh` 把「自身修订号 + 每个依赖服务的 impl.uid」拼成指纹，任何一个依赖缺席就整体置为 INACTIVE（`fiber.ts:617-628`）：

```ts
  _refresh() {
    let epoch = `${this._revision}`
    for (const name of Object.keys(this.inject)) {
      const impl = this._store[name]
      if (!impl) {
        epoch = INACTIVE
        break
      }
      epoch += ':' + impl.uid
    }
    this._setEpoch(epoch)
  }
```

服务出现或消失时，`reflect.notify` 遍历所有声明了该 inject 的 fiber，逐个 `_checkImpl` + `_refresh`（`reflect.ts:335-348`）；`_setEpoch` 发现指纹变了就启动 `_reload` 或 `_unload`（`fiber.ts:630-646`）。所以 ⑤ 的「原地复活」不需要任何专门代码：新 impl 的 uid 不同 → 指纹不同 → 自动重走加载（Java 类比：不是通知监听器「服务变了」，而是 K8s reconcile）。生命周期为 `PENDING → LOADING → ACTIVE → UNLOADING`。

换实现也可以不用运行时开关：把 yml 里 `provider-en` 行的 name 改成 `./src/provider-pirate.ts` 再重启，输出变成海盗腔，audit 与 consumer 一行不改。

## 6 什么时候用服务，什么时候用事件

|维度|服务注入 inject|事件订阅 ctx.on|
|---|---|---|
|依赖强度|强：服务必须先存在|弱：provider 在不在都行|
|激活时机|cordis 按依赖调度|自己随时可挂，收到事件才跑|
|适合表达|「我要用它完成我的工作」|「这件事发生了，我要知道 / 记录 / 追加动作」|
|失败语义|服务缺失 = 这段逻辑不能跑|没人监听 = 事件照发，什么也不发生|

![服务与事件的判断路径](diagrams/service-vs-event.svg)

交互版：[service-vs-event.html](diagrams/service-vs-event.html) · IR 源：[service-vs-event.architecture.json](diagrams/service-vs-event.architecture.json)

读图指引：从左侧问题出发，按「需要返回值吗」分流——要返回值走 `inject`（强依赖、等对方就绪），只要事实走 `ctx.on`（弱依赖、允许缺席）。

实践里最常见的错误，是把「通知别人」写成 provider 里的同步调用链：日志、统计、埋点依次调用，彼此无关的需求被迫跟着 provider 一起失败。改成 emit 后，provider 只负责「发生了什么」，每个监听者各自决定响应与失败处理——audit 就是那个「更适合的实体」：塞进 provider 得每次实现复制一遍，塞进 consumer 得跟着业务服务一起启停，都不对。反向边界同样要守：事件不保证有人听，关键业务动作不能「发个事件就算完成」——某个下游必须执行，它就该是服务调用而不是事件广播。

## 7 运行

```bash
cd examples/C01-cordis-seam-demo
pnpm install             # cordis + include / spec 依赖
pnpm start               # cordis CLI 读 cordis.yml（Node）：打印 ①～⑤ 的完整时序
pnpm run start:bun       # Bun 下直接跑 cordis 的 bin.js：输出逐行一致
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
pnpm test                # node:test：4 条断言（Bun 侧用 pnpm run test:bun）
```

`pnpm start` 就是 cordis CLI：读 `cordis.yml`，`Include` 把每行读成 Spec，Spec 再 import 模块并建 Fiber。挂插件的底层 API 是 `ctx.use()`；runner 行挂的 [src/index.ts](src/index.ts) 也只是普通插件：按 id 拿 Spec，用 `update({ disabled })` 做运行时开关。测试里为了最小装配会直接 `ctx.use` 插件模块（见 [src/index.test.ts](src/index.test.ts)）。 （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

![一次完整生命周期](diagrams/seam-lifecycle.svg)

交互版：[seam-lifecycle.html](diagrams/seam-lifecycle.html) · IR 源：[seam-lifecycle.sequence.json](diagrams/seam-lifecycle.sequence.json)

### 脚手架速览（照抄即可，原理在 C05 篇展开）

第一次接触当黑盒契约即可，「为什么」集中在 [C05 篇](../C05-cordis-loader-demo/README.md) 讲透。装配路径依赖 cordis 的四个可选 peer 包：`@cordisjs/spec`、`@cordisjs/include`、`@cordisjs/fs`、`@cordisjs/fs-node`，已写进 `package.json`。

|脚手架写法|黑盒契约|
|---|---|
|`cordis.yml` 的每一行|一个插件声明（Spec），由 Include 读入；`disabled: true` 的行不建 Fiber|
|`export const inject = ['greeter']`|runner 也是普通插件；读 Spec 不靠 inject，读服务才靠 inject|
|`row(ctx, id)`|`include.resolve(id)` 取 Spec；跨文件要拿对应 Include 实例的 `resolve()`|
|`entry.update({ disabled })` / `entry.dispose()`|运行时开关与卸载，等价于改清单再重启，但不重启进程|
|`entry.innerFiber`|真正执行 `apply` 的那层 fiber；配置层 inject 会拆成 outer/inner 两层（C05 篇③）|
|`STATE` 按值镜像|`FiberState` 是 const enum，编译后没有运行时对象，只能按值映射名字|
|`apply` 里 `void run(ctx)`|apply 必须同步返回，让 runner 自己的 fiber 先就位；否则 run() 等整棵树时把自己也等进去，死锁|
|结尾 `process.exit(0)`|cordis CLI 靠文件 watch 保持进程存活，演示做完要主动退出|

## 8 文件与验证

```text
C01-cordis-seam-demo/
├── package.json          # 依赖与脚本（Node / Bun 双运行时）
├── pnpm-workspace.yaml   # pnpm 11 设置：allowBuilds / minimumReleaseAge，不声明 packages
├── tsconfig.json         # 只做类型检查，不产出 JS
├── cordis.yml            # 唯一装配入口：插件清单与初始开关
├── src/
│   ├── seam.ts           # 1. Service Definition
│   ├── provider-en.ts    # 2. Provider（英文）
│   ├── provider-pirate.ts # 2'. 同一 seam 的另一个实现
│   ├── consumer.ts       # 3. 服务型 Consumer
│   ├── audit.ts          # 4. 事件型 Consumer
│   ├── index.ts          # runner 插件：运行时开关驱动场景
│   └── index.test.ts     # 4 条 node:test 断言（最小装配用 ctx.use）
└── diagrams/             # 四组图：代码逻辑 / 角色 / 生命周期 / 服务vs事件（各含 SVG / HTML / IR）
```

验证：`pnpm start`（Bun 侧逐行相同）末行「演示结束」、与第 2～5 节实测一致；`pnpm run typecheck` 无输出、退出码 0；`pnpm test` 4 条断言全绿。在仓库根目录跑 `pnpm run check:outputs C01-cordis-seam-demo` 可复核落盘输出。

完整工程，拷走即可离线安装运行；Node 需 22.18 以上（原生类型擦除），低于此版本改用 `pnpm run start:bun`（Bun 1.4.4 以上）。

## 9 延伸阅读

服务如何注册进全局表、依赖如何被解析与重调度，在本系列里分三处讲：**注册与按键查重**见 [C04 篇](../C04-cordis-isolate-demo/README.md)（isolate 全局表与「名字 → 键」查重），**fiber 的六态与 `_refresh` 指纹**见 [C02 篇](../C02-cordis-fiber-demo/README.md)，**dependents 握手**见本篇第 4 节（卸载有方向）。上游源码逐行可查：[core 源码目录](../../sources/cordis/packages/core/src/)（`service.ts` / `reflect.ts` / `fiber.ts` 三个文件）。

## 10 本篇不覆盖

- **Context 的元机制**（`extend` / `intercept` / `mixin` / `accessor`、`ctx.use` 的四种插件形态）：[C07 篇](../C07-cordis-context-derive-demo/README.md)。
- **五种派发的完整对照**（`emit` / `parallel` / `serial` / `bail` / `waterfall`）与 `internal/dispatch`：[C03 篇](../C03-cordis-events-demo/README.md)。
- **同名服务的多实现**（`isolate` 命名 realm）：[C04 篇](../C04-cordis-isolate-demo/README.md)。
- **配置树与装配**（`group` / 配置层 `inject` / `disabled` / 运行时 patch）：[C05 篇](../C05-cordis-loader-demo/README.md)；`include` 子树与 `applyPatches`：[C08 篇](../C08-cordis-include-patches-demo/README.md)。
- **HMR**（原位替换、epoch 级联、aborted 回滚）：[C06 篇](../C06-cordis-hmr-demo/README.md)。

## 11 小结

写一条 seam 就是四步：**写定义**（`abstract class X extends Service`，构造函数钉住服务名；模块增强导出 `ctx.x` 类型；事件写进 `Events` 接口）；**写 provider**（继承定义、实现方法、`new Impl(ctx)`；动作里 `emit` 事实，不判断有没有人听）；**写消费者**（要能力就 `export const inject = ['x']`，只要事实就 `ctx.on('x/event', …)`，不要为记日志去 inject 业务服务）；**写清单并验证四件事**（consumer 自动激活、禁用 provider 行后先卸 consumer 再回 pending、启用另一行后原地复活）。

上一篇：无（本系列第一篇） ｜ 下一篇：[C02 · Cordis 的 fiber 示例](../C02-cordis-fiber-demo/README.md)
