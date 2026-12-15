# C02 · Cordis 的 fiber 示例

本示例演示一个插件从挂上到卸载会经历什么：六态状态机、可逆 effect 的逆序回收、timer 作为 effect。rc.15 起 `@cordisjs/loader` 被 `@cordisjs/spec` 取代，演示改为**程序化装配**：runner 直接用 `ctx.use()` 拿到 Fiber 句柄，观察 LOADING / ACTIVE / PENDING / FAILED / DISPOSED 的真实时序；只有 timer 一行仍由 [cordis.yml](cordis.yml) 提供，用来证明声明式与程序化装配可以混用。

![C02 · 文件关系：Fiber 句柄 → 服务可用性 → 可逆 effect](diagrams/fiber-code-map.svg)

读图指引：左列是 runner 用 `ctx.use()` 建出的插件；中列是它们的运行态——`slow` 挂载后先 LOADING，`provider-a / provider-b` 提供 tick、`watcher` 等它（没有就 PENDING）；下排是 `watcher` / `noisy` / `alarms` 往 `state.ts` 写的观测记录，`alarms` 的闹钟来自 `@cordisjs/timer`。

交互版：[fiber-code-map.html](diagrams/fiber-code-map.html) · IR 源：[fiber-code-map.architecture.json](diagrams/fiber-code-map.architecture.json)

> **读法约定**：正文所有 `文件名:行号` 都指本仓快照 `sources/cordis/packages/core/src/`（cordis `4.0.0-rc.15`，正是本示例安装并运行的版本）。DSH 内置的是同一套机制的 fork（4.2.0，`sources/deepseek-harness/vendor/cordis/src`），代码排版与行号都不同，按符号名找、不要按行号找。

> **先跑起来**
>
> ```bash
> cd examples/C02-cordis-fiber-demo
> pnpm install
> pnpm start          # 打印 ①～⑤ 五段：六态状态机 → PENDING 等待 → effect 逆序回收 → timer 即 effect → apply 抛错
> ```
>
> **学完你能** —— 看懂 fiber 的六态状态机，诊断「插件没生效」该查 PENDING（依赖没到）还是 FAILED（apply 抛错），并保证副作用在卸载时被回收。
> **前置** —— 建议先读 [C01 篇](../C01-cordis-seam-demo/README.md)（插件与 seam 的四种角色）；全程离线，不需要 key。

## 1 机制：一切注册走 effect，「卸」就是「装」的返回值

不用框架管插件生命周期，三件事迟早出错：**半初始化**（init 走一半抛错，调用方拿到残废实例）、**清理顺序**（先关连接还是先停定时器全靠人记）、**忘记清理**（插件卸载了它注册的 `setInterval` 还在跑）。cordis 的做法：插件的一切注册都走 `ctx.effect()`，登记在所属 fiber 上，fiber 卸载时统一回收。

状态不是存的，是**算出来的**（`fiber.ts:387-392`）：

```ts
private _getState() {
  if (this.uid === null) return FiberState.DISPOSED
  if (this._error) return FiberState.FAILED
  if (this._runner.epoch !== INACTIVE) return FiberState.ACTIVE
  return FiberState.PENDING
}
```

六个状态没有任何一个字段直接保存：`state` 只是最近一次算出的结果（LOADING / UNLOADING 两个过渡态由过渡启动时显式写入），真正的事实是 uid / _error / epoch 三个量。**epoch 是白话里的「依赖指纹」**：fiber 自己的修订号，加上它每个依赖服务的 `impl.uid`，拼成一条字符串；换掉任何一个实现，指纹就变；缺一个依赖，整条指纹直接置为 INACTIVE（这一版不算数，fiber 回 PENDING 继续等）。`FiberState` 是 `const enum`（`fiber.ts:90`，顺序 `PENDING, LOADING, ACTIVE, FAILED, DISPOSED, UNLOADING, UPDATING`），编译后内联为数字、运行时不存在——示例的 `STATE` 数组按源码顺序自建映射。

![Fiber 的六态状态机](diagrams/fiber-states.svg)

交互版：[fiber-states.html](diagrams/fiber-states.html) · IR 源：[fiber-states.lifecycle.json](diagrams/fiber-states.lifecycle.json)

## 2 场景①：六态一遍——LOADING 与 UNLOADING 都暴露在观测窗口里

**装配**——观察对象是 `slow` 插件（apply 与清理都是 async）：

```ts
const slowFiber = ctx.use(slow)
await waitFor(() => stateOf(slowFiber) === 'LOADING')
```

**驱动**——启用后用有界轮询 `waitFor` 等 LOADING 到位；`dispose()` 刚返回时清理还没跑完、状态必然落在 UNLOADING——两个「进行中」状态都看得到，不靠定长 sleep 碰运气：

```ts
const disposing = slowFiber.dispose()
console.log('   dispose() 刚返回：', stateOf(slowFiber))
await disposing
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 3–11 行）：

```text
① 六态：PENDING → LOADING → ACTIVE → UNLOADING → DISPOSED
   [slow] apply 开始
   启用后立刻： LOADING
   [slow] apply 结束
   await 之后： ACTIVE
   dispose() 刚返回： UNLOADING
   清理完成： DISPOSED
```

**机制**——`ctx.use()` 同步返回 Fiber；`await fiber` 等它 settle（成功返回实例，失败抛错）。`dispose()` 先进入 UNLOADING，等 async 清理真正执行完才变 DISPOSED。

## 3 场景②：依赖的服务缺席——PENDING 不是错误，是等待

**装配**——`watcher` inject `tick`，`provider-a / provider-b` 各提供一份 `tick`：

```ts
export const inject = ['tick']
```

**驱动**——先挂 watcher，观察 PENDING；再挂 provider-a，等 watcher 激活；卸载 provider-a 回到 PENDING；换 provider-b 复活：

```ts
const watcherFiber = ctx.use(watcher)
await waitFor(() => stateOf(watcherFiber) === 'PENDING')
const a = ctx.use(providerA)
await a
await waitFor(() => stateOf(watcherFiber) === 'ACTIVE')
await a.dispose()
await waitFor(() => stateOf(watcherFiber) === 'PENDING')
const b = ctx.use(providerB)
await b
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 13–21 行）：

```text
② 依赖的服务缺席：PENDING 不是错误，是等待
   没有 provider： PENDING ，apply 次数 = 0
   [watcher] 第 1 次激活，tick.n = 1
   provider-a 上线： ACTIVE
   provider-a 卸载： PENDING （回到等待，而非销毁）
   [watcher] 第 2 次激活，tick.n = 2
   provider-b 上线： ACTIVE，apply 次数 = 2
```

**机制**——依赖未满足时 fiber 不执行 apply，停在 PENDING；依赖出现后自动激活；依赖消失后先卸载依赖方，再回到 PENDING。`apply` 次数是「重新激活」的证据，不是引用计数。

## 4 场景③：可逆 effect——同步清理按注册逆序完成

**装配**——`noisy` 注册两个 effect 与一个事件监听：

```ts
ctx.effect(() => { order.push('装 A'); return () => order.push('卸 A') })
ctx.effect(() => { order.push('装 B'); return () => order.push('卸 B') })
ctx.on('lab/ping', () => order.push('听到 ping'))
```

**驱动**——挂载后 emit 一次，卸载后再 emit 一次，观察监听器是否还在：

```ts
const noisyFiber = ctx.use(noisy)
await noisyFiber
ctx.emit('lab/ping')
await noisyFiber.dispose()
ctx.emit('lab/ping')   // 监听器已随 fiber 回收：这次 emit 什么也不发生
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 23–25 行）：

```text
③ 可逆 effect：同步清理按注册逆序完成，监听器随 fiber 消失
   顺序： 装 A → 装 B → 听到 ping → 卸 B → 卸 A
```

**机制**——fiber 的 effect 是一个栈：后注册的先清理；`ctx.on()` 返回的注销函数也是 effect，所以事件监听不需要手写 `off`。

## 5 场景④：timer 也是 effect——fiber 销毁，未触发的定时器一起取消

**装配**——timer 服务由 [cordis.yml](cordis.yml) 的一行提供，`alarms` inject `std:timer` 并注册两个 `ctx.timeout()`：

```ts
ctx.timeout(() => fired.push('早闹钟(30ms)'), 30)
ctx.timeout(() => fired.push('晚闹钟(200ms)'), 200)
```

**驱动**——挂载 alarms，等 60ms（早闹钟已触发、晚闹钟未到），卸载后再等 220ms：

```ts
const alarmsFiber = ctx.use(alarms)
await alarmsFiber
await sleep(60)
await alarmsFiber.dispose()
await sleep(220)
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 27–29 行）：

```text
④ timer 也是 effect：fiber 销毁，未触发的定时器一起取消
   60ms 时卸载 fiber，最终触发： 早闹钟(30ms)
```

**机制**——`ctx.timeout()` 把定时器登记成 effect，fiber 卸载时清掉未触发的 timer；晚闹钟不会再回调。

## 6 场景⑤：apply 抛错——FAILED，且仍然可以 dispose

**装配**——`broken` 的 apply 直接抛错：

```ts
export function apply() {
  throw new Error('装配期故意失败')
}
```

**驱动**——挂载后等 FAILED，再 dispose：

```ts
const brokenFiber = ctx.use(broken)
void brokenFiber.then(undefined, () => {})
await waitFor(() => stateOf(brokenFiber) === 'FAILED')
await brokenFiber.dispose()
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 31–34 行）：

```text
⑤ apply 抛错：FAILED，且仍然可以 dispose
   状态： FAILED
   dispose 后： DISPOSED
```

**机制**——apply 抛错把 fiber 置为 FAILED；FAILED 不是终态，`dispose()` 仍可回收它已经注册的 effect，不会留下半棵树。

## 7 运行

```bash
cd examples/C02-cordis-fiber-demo
pnpm start             # Node：程序化挂载五个插件，yml 只留 timer + runner
pnpm run start:bun     # Bun：输出逐行一致
pnpm run test          # 4 条断言
pnpm run typecheck
```

完整双运行时输出见 [runtime/out-node.txt](runtime/out-node.txt) 与 [runtime/out-bun.txt](runtime/out-bun.txt)。

## 8 文件与验证

```text
C02-cordis-fiber-demo/
├── cordis.yml            # 声明式部分：timer 服务行 + runner
├── src/index.ts          # runner：ctx.use() 建 Fiber，观察五段时序
├── src/index.test.ts     # 4 条断言
├── src/plugins/          # slow / watcher / provider-a/b / noisy / alarms / broken
└── src/seam.ts           # counters / order / fired 观测记录
```

## 9 延伸阅读

- **配置行怎么变成 Spec / Fiber**：[C05 篇](../C05-cordis-loader-demo/README.md)。
- **HMR 原位替换**：[C06 篇](../C06-cordis-hmr-demo/README.md)。
- **用 cordis 写一个小应用**：[C09 篇](../C09-cordis-app-demo/README.md)。

## 10 本篇不覆盖

- **`inject` 的服务键与 isolate**：[C01](../C01-cordis-seam-demo/README.md)、[C04](../C04-cordis-isolate-demo/README.md)。
- **事件的五种派发**：[C03 篇](../C03-cordis-events-demo/README.md)。
- **`Context` 派生（extend / intercept / accessor / mixin）**：[C07 篇](../C07-cordis-context-derive-demo/README.md)。

## 小结

装配在 `ctx.use()`（或 cordis.yml 的声明行），生命周期在 fiber：六个状态由 uid / _error / epoch / 过渡标记算出，依赖缺席时停在 PENDING，apply 抛错进 FAILED，卸载统一回收 effect。会看 fiber 状态，就能把「插件没生效」拆成「依赖没到」和「代码抛错」两种可诊断的情况。

上一篇：[C01 · Cordis 的 seam 示例](../C01-cordis-seam-demo/README.md) ｜ 下一篇：[C03 · Cordis 的事件示例](../C03-cordis-events-demo/README.md)
