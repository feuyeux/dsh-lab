# C04 · Cordis 的 isolate 示例

`isolate` 只回答一个问题：**同一个服务名（比如 `notifier`），能不能在「正式区」和「测试沙箱」里指向两份不同的实现，同时继续共用「全局日志本（`logbook`）」？**

本示例用这一个故事讲透 `isolate` 的全部机制，不写一行 `ctx.use()`，全部隔离都声明在 [cordis.yml](cordis.yml) 的 `isolate:` 字段里；全程离线、无需 key（Node ≥22.18 / Bun ≥1.4.4）。

> **先跑起来**
>
> ```bash
> cd examples/C04-cordis-isolate-demo
> pnpm install
> pnpm start          # 跑三个场景：撞车与共存 → 穿透与停摆 → 同域事件与卸载边界
> ```
>
> **学完你能** —— 用「服务名 → 插座（symbol 键）→ 实现」三层模型判断同名服务何时撞车、何时共存，并在 `cordis.yml` 里用 `isolate:` 隔离指定服务而不切断公共依赖。
> **前置** —— 建议先读 [C01 篇](../C01-cordis-seam-demo/README.md)（服务注册与 `inject`）；全程离线，不需要 key。

> **引用口径**：本篇源码摘录与行号对应本仓上游快照 `sources/cordis` v4.0.0-rc.15（`packages/core/src` 与 `packages/spec/src`），与示例锁定版本 `cordis 4.0.0-rc.15` 一致。

![C04 · isolate 的装配：正式区与沙箱，只换 notifier 的插座](diagrams/isolate-assembly.svg)

读图指引：从上往下逐行对照——左列是 `cordis.yml` 的四个配置行，右列是它们各自落成的插件与键：`prod-*` 两行不写 `isolate` 落 root 默认键（● ▲），`sandbox-notifier` 写 `isolate: sandbox` 换新键（○），runner 行负责在运行时动态改写。交互版：[isolate-assembly.html](diagrams/isolate-assembly.html) · IR 源：[isolate-assembly.architecture.json](diagrams/isolate-assembly.architecture.json)

## 1 机制：isolate 换的是「插座」，不是实现

在 Cordis 里，拿服务不是「服务名 → 实现」一步直达，中间隔着一把 `symbol` 充当的**插座（键）**：

- **没有 `isolate` 时**，整个应用共用同一张默认插座表：`'notifier'` 指向 `#默认插座`，谁再往里 `provide('notifier', ...)` 都会撞车报错。
- **写了 `isolate: { notifier: 'sandbox' }` 时**，Cordis 会给当前上下文复制一张**以父表为原型的映射表**，只把 `'notifier'` 改成新插座；表上**没写**的 `'logbook'` 沿着原型链往上找，拿到的依然是 `root` 的那个全局日志本。

![C04 · isolate：服务名 → 插座（键）→ 实现，两域对照](diagrams/isolate-domains.svg)

读图指引：从上往下看 `runner → root 的 store`，再看左右两侧：`●` 与 `○` 是 `notifier` 的两把不同插座（所以两份实现共存），`▲` 是 `sandbox` 没写的 `logbook`（穿透共用），`▲′` 是强行把 `logbook` 划进空插座后的停摆状态。交互版：[isolate-domains.html](diagrams/isolate-domains.html) · IR 源：[isolate-domains.architecture.json](diagrams/isolate-domains.architecture.json)

`isolate` 的核心实现只有三行（`sources/cordis/packages/core/src/context.ts:73-77`）：

```ts
isolate(name: string, label?: symbol) {
  const shadow = Object.create(this[symbols.isolate])  // 以父表为原型：没写的名字自动沿原型链继承
  shadow[name] = label ?? Symbol(name)                 // 只改写这一个名字对应的插座
  return this.extend({ [symbols.isolate]: shadow })
}
```

而在 `cordis.yml` 里写字符串标签 `notifier: sandbox` 时，`Spec` 会按 `Symbol.for('cordis.isolate.<名字>@<label>')` 算出同一把全局 symbol（`sources/cordis/packages/spec/src/index.ts` 的 `accessGlobal()`）。

## 2 场景①：同名服务，不隔离撞车，隔离后共存

**装配**——[cordis.yml](cordis.yml) 里用同一份插件文件 [src/plugins/notifier-provider.ts](src/plugins/notifier-provider.ts) 挂两行：正式区不写 `isolate`，沙箱写 `notifier: sandbox`：

```yaml
- id: prod-notifier
  name: ./src/plugins/notifier-provider.ts
  config: { channel: 正式短信 }

- id: sandbox-notifier
  name: ./src/plugins/notifier-provider.ts
  isolate:
    notifier: sandbox
  config: { channel: 沙箱假发信 }
```

**驱动**——[src/index.ts](src/index.ts) 在不隔离的 `rootCtx` 上尝试再注册一份 `notifier`，再对比两域读取结果：

```ts
try {
  rootCtx.provide('notifier', { channel: '撞车的那份', send: (msg: string) => msg } as never)
} catch (error) {
  console.log(`   不隔离再注册：${(error as Error).message}`)
}
console.log(`   隔离后各自独立：root=${channelOf(rootCtx)} / sandbox=${channelOf(sandboxCtx)}`)
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 4–7 行）：

```text
① 同名服务，不隔离会撞车，隔离后可共存：
   不隔离再注册：service "notifier" has been registered at <notifier-provider>
   隔离后各自独立：root=正式短信 / sandbox=沙箱假发信
   结论：store 按「插座（symbol 键）」查重，不按服务名查重；换了插座就能两份同时活着
```

**机制**——`provide()` 的查重逻辑是 `if (this.store[key]) throw ...`（`sources/cordis/packages/core/src/reflect.ts:242-248`）。`store` 只认 `symbol` 键、不认服务名字符串：`rootCtx` 两次都落在同一个默认键上，所以报错；`sandbox-notifier` 换成了 `notifier@sandbox` 这把新键，两份实现就能和平共存。

## 3 场景②：只隔离写出的名字——没写自动穿透，划进空插座就停摆

**装配**——[src/plugins/worker.ts](src/plugins/worker.ts) 声明 `inject = ['logbook']`，配置里只写 `notifier: sandbox`，故意不写 `logbook`：

```yaml
- id: prod-logbook
  name: ./src/plugins/logbook-provider.ts
  config: { label: 全局日志本 }

- id: sandbox-worker
  name: ./src/plugins/worker.ts
  isolate:
    notifier: sandbox
```

**驱动**——[src/index.ts](src/index.ts) 先确认 `sandbox-worker` 启动时穿透拿到了 `root` 的 `logbook`，再通过 `entry.update()` 把 `logbook` 也划进 `sandbox`（空插座），观察它停摆后再改回来：

```ts
await sandboxWorker.update({ isolate: { notifier: 'sandbox', logbook: 'sandbox' } })
await waitFor(() => stateOf(sandboxWorker.innerFiber) === 'PENDING', { what: 'sandbox-worker 停摆（PENDING）' })

await sandboxWorker.update({ isolate: { notifier: 'sandbox' } })
await waitFor(() => stateOf(sandboxWorker.innerFiber) === 'ACTIVE', { what: 'sandbox-worker 复活（ACTIVE）' })
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 9–16 行）：

```text
② 没写进 isolate 的服务自动穿透；划进空插座则停摆：
   sandbox-worker 只隔离了 notifier，logbook 键与 root 相同？ true（启动时已拿到全局日志本）
   运行时把 logbook 也划进 sandbox（指向没人 provide 的新插座）...
   划进空插座后：sandbox-worker = PENDING（缺 logbook 停摆）
   把 logbook 从 isolate 拿掉（指回 root 的全局日志本）...
   [sandbox-worker] 启动成功，使用 = 全局日志本
   拿掉隔离后：sandbox-worker = ACTIVE（重新激活，见上一行日志）
   结论：隔离逐名字生效——写了才换插座，没写沿原型链共用父级
```

**机制**——`_getImpl()` 按 `this.ctx[symbols.isolate][name]` 取键（`sources/cordis/packages/core/src/reflect.ts:212-218`）。没写进 `isolate` 的 `logbook` 沿原型链指向 `root` 的那把键，所以能穿透共用；一旦把 `logbook` 改写成 `sandbox` 新键，新键在 `store` 里没有对应实现，`inject` 失供导致 fiber 退回 `PENDING`，拿掉后立刻指回 `root` 键并重新激活。

## 4 场景③：同名字 + 同 label 才算同域（事件过滤与卸载边界）

**名词对齐**——本场景标题里的词各指什么（均与条目 `id:`、yaml `name:`（插件文件路径）、`config.label`（日志本显示文案）无关）：

- **名字** = 服务名，即 `provide('notifier', ...)` 里那个字符串，对应 `isolate:` 映射的**键名**——示例里是 `notifier`；
- **label** = `isolate:` 映射的**值**——示例里是 `sandbox`；不写 `isolate:` 的正式区走默认值；

**装配**——[src/plugins/audit-listener.ts](src/plugins/audit-listener.ts) 挂了两行：正式审计不写 `isolate`，沙箱审计同样写 `notifier: sandbox`：

```yaml
- id: prod-audit
  name: ./src/plugins/audit-listener.ts
  config: { tag: 正式审计 }

- id: sandbox-audit
  name: ./src/plugins/audit-listener.ts
  isolate:
    notifier: sandbox
  config: { tag: 沙箱审计 }
```

**驱动**——[src/seam.ts](src/seam.ts) 里的 `Notifier` 继承自 `Service`，`send()` 通过 `this.ctx.emit(this, 'notifier/sent', text)` 派发事件；[src/index.ts](src/index.ts) 分别在正式区与沙箱区发一条通知，最后把 `sandbox-notifier` 停用：

```ts
console.log(`   正式区发通知    -> ${collectAudit(() => rootCtx.get('notifier')!.send('验证码 1234'))}`)
console.log(`   沙箱区发通知    -> ${collectAudit(() => sandboxCtx.get('notifier')!.send('验证码 1234'))}`)
await sandboxNotifier.update({ disabled: true })
await include.settle()
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 18–23 行）：

```text
③ 同名字 + 同 label 才算同一个域（事件与卸载都不串台）：
   sandbox-notifier 与 sandbox-audit 共用 sandbox 标签，notifier 键相同？ true
   正式区发通知    -> 正式审计收到 -> [正式短信] 验证码 1234
   沙箱区发通知    -> 沙箱审计收到 -> [沙箱假发信] 验证码 1234
   停用沙箱通知后  -> sandbox=(未注册) / root=正式短信
   结论：以 Service 派发的事件与卸载影响，都精确限定在同一个键的成员内
```

**机制**——`Service` 基类的事件过滤器 `[symbols.filter]` 只比对一句话：`ctx[symbols.isolate][this.name] === this.ctx[symbols.isolate][this.name]`（`sources/cordis/packages/core/src/service.ts:39-41`）。因为 `sandbox-notifier` 和 `sandbox-audit` 对 `notifier` 算出了同一把键，它们才互相听得见；而停用 `sandbox-notifier` 也只注销这把键上的实现，正式区的 `正式短信` 毫发无损。

## 5 运行

```bash
cd examples/C04-cordis-isolate-demo
pnpm install
pnpm start             # Node 下跑完整三场景
pnpm run start:bun     # Bun 下跑，输出逐行一致
pnpm run test          # 运行 3 条最小断言（src/index.test.ts）
pnpm run typecheck     # tsc --noEmit 类型校验
```

如只想用 29 行裸代码看最精简的原生 API 演示，也可以直接跑 `node minimal.mjs`。

完整双运行时输出见 [runtime/out-node.txt](runtime/out-node.txt) 与 [runtime/out-bun.txt](runtime/out-bun.txt)（除首行调用回显外逐行一致）。

## 6 文件与验证

```text
C04-cordis-isolate-demo/
├── package.json / tsconfig.json / pnpm-workspace.yaml
├── cordis.yml                     # 唯一装配清单：正式区 vs 沙箱（7 行）
├── minimal.mjs                    # 29 行裸代码对照版（可选快速预览）
└── src/
    ├── seam.ts                    # Notifier 服务与 notifier/sent 事件契约
    ├── index.ts                   # runner：驱动三个场景
    ├── index.test.ts              # 3 条最小断言（共存 / 撞车 / 事件隔离）
    └── plugins/
        ├── notifier-provider.ts   # 通知服务提供者（被隔离）
        ├── logbook-provider.ts    # 全局日志本提供者（不隔离，穿透共用）
        ├── audit-listener.ts      # 审计监听器（验证同域事件过滤）
        └── worker.ts              # 生命周期探针（inject: ['logbook']）
```

## 7 延伸阅读

想看 `isolate` 表如何嵌入 `Context` 的原型链与代理查找路径，见上游源码 [context.ts](../../sources/cordis/packages/core/src/context.ts)、[reflect.ts](../../sources/cordis/packages/core/src/reflect.ts) 与 [spec/src/index.ts](../../sources/cordis/packages/spec/src/index.ts)。

## 8 本篇不覆盖

- **`intercept` 与 `extend`**（配置拦截与上下文扩展）：[C07 篇](../C07-cordis-context-derive-demo/README.md)。
- **事件五种派发模式本身**（`emit` / `waterfall` / `serial` 等）：[C03 篇](../C03-cordis-events-demo/README.md)。
- **配置树 `group` / `Spec.update` 机制细节**：[C05 篇](../C05-cordis-loader-demo/README.md)。
- **dsh 的两级 `scope` 隔离**：[D17 篇](../D17-dsh-scope-demo/README.md)。

## 9 小结

`isolate` 的全部规律浓缩成两句话：**写了哪几个名字就只换哪几个名字的插座，没写的继续用父级的；同名服务只要落在不同插座就能共存，而按服务派发的事件和卸载波及范围也精确等于同一把插座上的成员。**

上一篇：[C03 · Cordis 的事件示例](../C03-cordis-events-demo/README.md) ｜ 下一篇：[C05 · Cordis 的 spec 示例](../C05-cordis-loader-demo/README.md)
