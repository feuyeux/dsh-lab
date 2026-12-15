# D17 · scope 的两级隔离：注册视图与事件路由

`@deepseek-ai/dsh-scope` 只做两件事：**给注册打一个「归属 + 可见范围」的 tag，给事件派发提供一个「沿父链向上放行」的 thisArg 过滤器**。父 scope 与子 scope 各注册一份同名条目，子读到自己的那份，父仍读父的；祖先 scope 的监听器能收到子 scope 派发的事件，反向不行。最后与 `ctx.isolate('name')` 并列对照——一个改事件路由与注册视图，一个改服务可见性。

> **先跑起来**
>
> ```bash
> cd examples/D17-dsh-scope-demo
> pnpm install
> pnpm start          # 打印四级对照：父子 scope 的注册视图与事件路由 + 跑 14 条断言
> ```
>
> **学完你能** —— 用 createScope 给注册表打两级隔离，并说清它与 cordis isolate 的分工。
> **前置** —— C03（事件派发）、C04（isolate realm）；全程离线，不需要 key。

![D17 · scope 的两级隔离：注册视图与事件路由](diagrams/scope-two-levels.svg)

交互版：[scope-two-levels.html](diagrams/scope-two-levels.html) · IR 源：[scope-two-levels.architecture.json](diagrams/scope-two-levels.architecture.json)

全程 in-process：`new Context()` 起树，不 boot、不读 `DSH_HOME`、不落 `.dsh-home`、不需要 `LLM_API_KEY`。版本面 `@deepseek-ai/cordis` 4.2.0 + `@deepseek-ai/dsh-scope` 0.3.0-rc.2；Node / Bun 双运行时输出一致（首行 runtime 标识除外）。

> **引用口径**：`index.ts:行` / `store.ts:行` 指本仓快照 [scope 包源码](../../sources/deepseek-harness/packages/core/scope/src/index.ts)（与 npm 上 0.3.0-rc.2 逐字节一致）。`context.ts` / `reflect.ts` / `events.ts` 的行号按**上游 4.0.0-rc.15 快照** `sources/cordis/packages/core/src/` 标注；本示例实际安装的是 `@deepseek-ai/cordis` 4.2.0（fork，实现同形、行号不同），行为由 `验收4a/4b` 在 4.2.0 上实测。升级后行号会漂，一律按符号名找。

## 0 知识点清单

本篇 十二 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 注册视图是「沿父链合成、nearest wins」：global → 最远祖先 → 本 scope，后写覆盖先写，各层自己的表一个字节都不改 | 第 1 节 · `examples/D17-dsh-scope-demo/src/registry.ts:132` |
| K2 | 事件路由只向上放行：filter 从派发 key 沿 `scopeParents` 向上找打 tag 的监听器，祖先与本人命中、子与平级出局 | 第 3 节 · `examples/D17-dsh-scope-demo/src/events.ts:50` |
| K3 | scope 不碰服务存储：注册表只按 `scopeOf(ctx)` 归档，服务可见性由 isolate 的桶决定 | 第 5 节 · `examples/D17-dsh-scope-demo/src/registry.ts:69` |
| K4 | 同名不是冲突：只有往**同一层**再插一次才报错，落在不同 scope 层的同名各算一份 | 第 2 节 · `examples/D17-dsh-scope-demo/src/registry.ts:49` |
| K5 | 匿名条目不参与 merge：`merge()` 靠名字去重，继承祖先的匿名贡献要自己沿 `chainLayers` 拼 | 第 2 节 · `examples/D17-dsh-scope-demo/src/registry.ts:155` |
| K6 | 注册是 effect：写与回收是同一个 fiber 的两面，撤完这层空了才删层 | 第 2 节 · `examples/D17-dsh-scope-demo/src/registry.ts:101` |
| K7 | `revision` 单调递增＝宿主该重新合成 prompt 的信号（落账与回收各通知一次） | 第 2 节 · `examples/D17-dsh-scope-demo/src/registry.ts:88` |
| K8 | scope key 是不透明对象：同一性靠引用比较，不需要任何全局注册表 | 第 2 节 · `examples/D17-dsh-scope-demo/src/lab.ts:54` |
| K9 | 派发必须由载体当 `thisArg`，subject 只能走参数：载体读不到 subject 的属性 | 第 4 节 · `examples/D17-dsh-scope-demo/src/events.ts:73` |
| K10 | 未打 tag 的监听器是「公共频道」：它恰恰收得最全，不是收不到 | 第 4 节 · `examples/D17-dsh-scope-demo/src/index.ts:171` |
| K11 | `{ global: true }` 是显式逃生门：完全绕过过滤器，连底座 filter 也不看 | 第 4 节 · `examples/D17-dsh-scope-demo/src/index.ts:191` |
| K12 | scope ≠ isolate：isolate 分服务存储的桶，scope 只加一个 Symbol 标签，不分桶 | 第 5 节 · `examples/D17-dsh-scope-demo/src/isolate.ts:66` |

## 1 机制：一个 key，两条方向相反的规则

**考点** —— K1、K2、K3

scope 不是对象树、不是容器，也不是「子上下文」：它是打在 context 上的一个不透明 key（`ScopeKey = object`，`index.ts:14-15`，同一性靠引用比较），外加两条共用同一个父链关系的规则——`scopeParents`（`index.ts:32-39`，注释原文 "One relation powers both directions"）：

- **注册视图（向下继承）**：scope-aware 注册按 `scopeOf(ctx)` 归到 global 层或某个 exact-scope 层；读时沿链**从最远祖先到本层**合成，后写覆盖先写 → nearest wins。父看不到子。
- **事件路由（向上放行）**：派发用 `scopeTarget(base, key)` 造只带路由状态的载体；监听器按注册时的 tag 过滤——未打 tag 全局可见，tag 等于派发 key 或它是祖先的才可见。

实验台三级结构（`examples/D17-dsh-scope-demo/src/lab.ts`）：

```text
root（无 tag，global 层）
  └─ parent  ← parentKey
       ├─ child   ← childKey     （两级：child.parent = parentKey）
       └─ sibling ← siblingKey   （同父：用来证明平级不互通）
```

两条边界：**一个 context 只带一个最近的 tag**（`scopeOf`，`index.ts:149-156`，层级住在 key 的父链里）；**scope 不碰服务存储**（[scope 包 README](../../sources/deepseek-harness/packages/core/scope/README.md) 第 98 行）——场景 ④ 专门对照。

## 2 场景①：注册视图——同名三份，nearest wins

**考点** —— K4、K5、K6、K7、K8

**装配**——三个 key + 三次 `createScope`，再往 global / parent / child 各注册一份同名 `greet`（`examples/D17-dsh-scope-demo/src/lab.ts:54-67`，逐字，省略处已标注）：

**驱动**——下面的代码就是这三份注册的现场：

```ts
  // …（先是三个 key：parentKey / childKey / siblingKey，都是 {}）
  const parent = createScope(root, parentKey)
  // 第二级：建 scope 的同时把 key 接到父 key 上（options.parent）。
  const child = createScope(root, childKey, { parent: parentKey })
  const sibling = createScope(root, siblingKey, { parent: parentKey })

  prompts.named(root, 'greet', 'global greet')
  prompts.named(parent.ctx, 'greet', 'parent greet')
  prompts.named(child.ctx, 'greet', 'child greet')
```

出处：`examples/D17-dsh-scope-demo/src/lab.ts:54-67`（锚点 [K8] 在 :54）

`createScope` 返回 `{ ctx, rawDispose, dispose }`（`index.ts:104-112`、工厂 `:129-147`）；`ctx` 是 `fiber.ctx.extend({ [kScope]: key })`（`:140`），`options.parent` 在建 scope **之前**调 `bindScopeParent`（`:138`）。

**实测**（`examples/D17-dsh-scope-demo/src/index.ts` 读四个视图 + 两个 exact 层 + 匿名链，再 dispose 子 scope 看回落）：

```text
=== S1 注册视图：global / parent / child 各一份 greet ===
scope 链（child）= child → parent
   …（略）
dispose child 后：parent 视图 greet = parent greet
dispose child 后：child exact 层 = (已回收)，revision 5 → 7
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 3–14 行）

**机制**——读路径 `merge(scope, pick)`：先放 global 层，再按 `chainLayers(scope)`（最远祖先在前、本 scope 最后）逐层 `Map.set`（`store.ts:201-217`）——后写覆盖先写，各层自己的表一个字节都不改。

写路径 `layers.effect(ctx, action, { label })` 用 `scopeOf(ctx)` 决定落哪层，并包进 `ctx.effect`（`store.ts:219-266`）——「注册」与「回收」是同一个 fiber 的两面。两个易忘点：**同名不是冲突**，只有往同一层再插一次才报错（`NamedEntries.insert`，`store.ts:43-54`）；**匿名条目不会自动 merge**，`merge` 按名字去重，消费者要自己沿 `chainLayers` 拼（`store.ts:107-150`，每次 append 一个独立 `Symbol`）。

dispose 侧：先 `fiber.dispose()` 再等 `fiber.inertia` 清零（`quiesceFiber`，`index.ts:114-118`），并发收敛到同一 Promise（`:141-146`），撤完这层空了才删（`store.ts:257-262`）——S1 末三行即此，`revision` 5 → 7 是两条贡献各通知一次。

## 3 场景②：事件路由——只向上放行

**考点** —— K2、K9

**装配**——`examples/D17-dsh-scope-demo/src/events.ts` 声明事件（`this` 必须是载体，裸 subject 派发是编译错误），`pingTarget()` 只是 `scopeTarget()` 的薄包装，监听器统一走 `listen()`：

**驱动**——挂四个监听器，各向三个 key 派发一次：

```ts
export function listen(ctx: Context, label: string, hits: PingHit[]): () => boolean {
  return ctx.on(PING, (subject, route) => {
    hits.push({ listener: label, route, subject: subject.label })
  })
}
```

出处：`examples/D17-dsh-scope-demo/src/events.ts:75-79`（锚点 [K9] 在 :73）

**实测**——root / parent / child / sibling 各挂一个监听器，向三个 key 各派发一次：

```text
=== S2 事件路由：向父放行，向子/平级不放行 ===
派发给 child   → untagged, parent, child
派发给 parent  → untagged, parent
派发给 sibling → untagged, parent, sibling
```

**机制**——`scopeTarget(base, key)` 只提供 `[Context.filter]`（`index.ts:158-185`）。cordis 派发时对每个监听器调 `filter.call(thisArg, hook.ctx)`，`hook.ctx` 是**注册监听器时所用的 context**（快照 `events.ts:163-168` 的 `{ ctx: this.ctx, … }` 与 `:89-92` 的 `.filter(hook => hook.global || !filter || filter.call(thisArg, hook.ctx))`）。scope 的 filter（`index.ts:171-182`）：

```ts
      if (baseFilter !== undefined && !baseFilter.call(base, ctx)) return false
      const tag = scopeOf(ctx)
      if (tag === undefined) return true
      for (let cursor = key; cursor !== undefined; cursor = scopeParents.get(cursor)) {
        if (cursor === tag) return true
      }
      return false
```

出处：`sources/deepseek-harness/packages/core/scope/src/index.ts:174-180`

四步：底座 filter 不通过就出局 → 未打 tag 的监听器放行（公共频道，场景 ③）→ 从派发 key 沿 `scopeParents` 向上找 tag → 找不到拒绝。底座 filter 是**求与**不是覆盖（`index.ts:171-175`，`验收2c`），`{ global: true }` 连底座都不看（`events.ts:92`，`验收3d` 演示一次，不推荐业务用）。

## 4 场景③：未打 tag 的监听器与载体证据

**考点** —— K9、K10、K11

**装配**——两个载体：带 key 的 `pingTarget(base, childKey)` 与不带 key 的 `pingTarget(base, undefined)`；监听器挂在 root / parent / child 上（`examples/D17-dsh-scope-demo/src/index.ts:149-150`、`:174-178`）。

**驱动**——先打印三个证据函数，再向 unkeyed / parent / sibling 各派发一次看 `untagged` 是否总在场，最后挂一个 `{ global: true }` 监听器再派发一次。

**实测**：

```text
=== S3 未打 tag 的监听器：全局通道与载体证据 ===
isScopeCarrier(target) = true
   …（略）
派发给 sibling → untagged, parent（untagged 在场=true）
sibling 上的 { global: true } 监听器收到子 scope 派发 = true
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 21–33 行）

**机制**——未打 tag 的监听器是「公共频道」：`scopeOf(ctx) === undefined` 时 filter 直接 `return true`（`index.ts:175-176`）——**别**把「没打 tag」当成「收不到」，它恰恰收得最全。载体用三个函数自证：

| 函数 | 读什么 | 源码 |
|---|---|---|
| `isScopeCarrier(value)` | 是不是 `scopeTarget()` 造的载体（内部 `WeakMap` 有记录） | `index.ts:187-194`、`:30` |
| `carrierKeyOf(value)` | 载体的路由 key；非载体或无 key 都是 `undefined` | `index.ts:196-204` |
| `scopeChainOf(key)` | `[key, parent, …]`，nearest first；`undefined` 得空数组 | `index.ts:93-102` |

载体类型是 `object & { readonly [ScopedBrand]: T }`（`index.ts:22-27`），品牌只在类型里：运行时是带 Symbol 过滤函数的普通对象，**读不到 subject 属性**——所以派发必须由载体当 `thisArg`，subject 只能走参数。

## 5 场景④：scope ≠ isolate

**考点** —— K3、K12

**装配**——`examples/D17-dsh-scope-demo/src/isolate.ts` 在同一 root 下开两个命名 realm，各注册一份同名服务（逐字，省略处已标注，`:70-76`）：

**驱动**——读三个视角，再在 realm A 里开一个 scope 并重复注册同名服务：

```ts
  // …（const root = new Context() 一行）
  const realmA = root.isolate(LAB_CONFIG)
  const realmB = root.isolate(LAB_CONFIG)

  // 插件加载是异步的：await 到 fiber 落地，服务才处于 ACTIVE 可读状态。
  await realmA.plugin(LabConfig, 'realm-a')
  await realmB.plugin(LabConfig, 'realm-b')
```

出处：`examples/D17-dsh-scope-demo/src/isolate.ts:66-76`（锚点 [K12] 在 :66）

**实测**——读三个视角后，**在 realm A 里开一个 scope**，用 scope 读服务、并在 scope 里再注册一次同名服务：

```text
=== S4 对照 ctx.isolate()：服务可见性 vs 注册视图 ===
服务名 = labConfig；realm A 的实现 tag = realm-a，realm B 的实现 tag = realm-b
   …（略）
realm B 下开的 scope 读到 = realm-b（没有新的一份，tag 原样透出）
在 scope 里再注册同名服务 → service "labConfig" has been registered at <LabConfig>
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 35–41 行）

**机制**——isolate 只在 context 的 isolate 字典上 shadow 一个 symbol（`context.ts:73-77`）：

```ts
  isolate(name: string, label?: symbol) {
    const shadow = Object.create(this[symbols.isolate])
    shadow[name] = label ?? Symbol(name)
    return this.extend({ [symbols.isolate]: shadow })
  }
```

出处：`sources/cordis/packages/core/src/context.ts:102-106`

`Service` 注册时用这个 symbol 当服务存储的键（`reflect.ts:233-249`），同桶重复注册直接抛（`:245-247`）——同名能有两份，是因为落在两个桶里。而 `createScope` 全部动作只是 `ctx.plugin(noop)` 加 `extend` 一个 Symbol 标签（`index.ts:137-147`）：没有新桶、没有改 key，scope 只是**继承**铸它的那个 realm 的可见性。

| 维度 | scope（`dsh-scope`） | isolate realm（cordis） |
|---|---|---|
| 改的是什么 | 注册表条目归属与可见范围 + 事件监听器准入 | 服务存储的桶（`get`/`provide`/`inject`） |
| 同名两份 | 落在不同 scope 层，读时沿链合成 | 落在不同 isolate 桶，读时按桶取 |
| 可见方向 | 注册**向下**继承；事件**向上**放行 | 无方向：桶与桶平行 |
| 是安全边界吗 | 否：同进程可信插件之间的路由 | 否：同进程的可见性分桶 |
| 典型误用 | 以为能给同名服务分家 | 以为会隔离工具表 / 事件 |

**别把 scope 当 isolate 用**：① 想给同名服务分家——服务存储没有 scope 这一维，S4 最后一抛就是证据，要分家用 `ctx.isolate()`；② 想用 isolate 隔离注册表——realm 只换服务 key，注册表不按 `scopeOf()` 归档照样全局一份（[scope 包 README](../../sources/deepseek-harness/packages/core/scope/README.md) 第 98 行第一条）；③ 想拿 scope 当权限边界——它只路由可信同进程插件（同 README 第 60 行），既不沙箱也不鉴权，执行边界看 [D09](../D09-dsh-sandbox-demo/README.md)。

> 小坑：cordis 4.2.0 的 `ctx.get()` 每次读套一层 traceable 代理，实例 `===` 比较没有意义——本示例比 `tag`，不比引用。

## 6 运行

```bash
pnpm install            # 2 个 dsh 系依赖 + 3 个工具链依赖，全部精确 pin
pnpm start              # Node：S1–S4，末行 SCOPE_OK
pnpm test               # node --test：14 pass / 0 fail；test:bun 同
pnpm run typecheck      # tsc -p tsconfig.json，0 错误
```

入口是 `node --import tsx/esm src/index.ts`（`start:bun` 走 Bun 原生转译），没有 CLI、没有构建步骤。两份 YAML 刻意留空——**`dsh-scope` 是库不是插件**，真实宿主里 scope 藏在注册表插件的 `apply()` 内部。

（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

## 7 文件与验证

```text
D17-dsh-scope-demo/
├── package.json / tsconfig.json / pnpm-workspace.yaml   # 依赖精确 pin；strict + noEmit
├── cordis.yml / cordis.patch.yml    # 刻意留空：库不是插件
└── src/
    ├── index.ts          # S1–S4 场景 + 断言，末行 SCOPE_OK
    ├── lab.ts            # 两级实验台：root + parent/child/sibling
    ├── registry.ts       # ScopedLayers + NamedEntries + AnonymousEntries 最小注册表
    ├── events.ts         # lab/ping 声明、scopeTarget 载体、listen()
    ├── isolate.ts        # 对照面：两个 isolate realm 各一份 LabConfig
    └── scope.test.ts     # 14 个 node:test 用例（验收 1–4）
```

`src/scope.test.ts` 14 个用例（前 12 纯机制、后 2 对照 isolate），每条对应一段实测：`1a–1e` → 场景 ①，`2a–2c` → ②，`3a–3d` → ③，`4a–4b` → ④。

三次反向验证（改完立刻还原，记录 fail 集合）：去掉 `child` 的 `{ parent: parentKey }` → `1b/1d/1e/2a/2b/2c/3b` 红；让 `PromptRegistry.resolve()` 忽略 scope → `1a/1b/1c/1d` 红；让 `createRealmPair()` 把两份 `LabConfig` 注册进同一 realm → `4a/4b` 红。

## 8 延伸阅读

scope 的真实消费者：工具表按 `scopeOf()` 归档（[D02](../D02-dsh-tool-pipeline-demo/README.md)），agent 级 scope 与子 agent 委派（[D05](../D05-dsh-agent-loop-demo/README.md)、[D10](../D10-dsh-subagent-demo/README.md)）。两条规则的源码逐行读 [scope index.ts](../../sources/deepseek-harness/packages/core/scope/src/index.ts) 与 [store.ts](../../sources/deepseek-harness/packages/core/scope/src/store.ts)。

## 9 本篇不覆盖

- **agent loop / agent-scope 运行时**（每个 agent 一个 key，外层组合观察子 agent）：[D05](../D05-dsh-agent-loop-demo/README.md)、[D10](../D10-dsh-subagent-demo/README.md)。
- **工具注册表的完整可见性规则**（还有 `toolOrder`、前置策略、执行器）：[D02](../D02-dsh-tool-pipeline-demo/README.md)。
- **`bindScopeParent` 的 rebind 与复合 effect 顺序**：`ScopeParentBinding.rebind`（`index.ts:42-51`）服务会话重组；本示例只用一次性的 `options.parent`，`rawDispose` 嵌套顺序也未展开。
- **多成员策略集 / 一个 context 多个 scope tag**：当前契约是「一个 context 一个最近的 tag」（[scope 包 README](../../sources/deepseek-harness/packages/core/scope/README.md) 第 99 行），不做集合。
- **安全边界**：scope 只路由可信同进程插件（同 README 第 60 行），既不沙箱也不鉴权；执行边界见 [D09](../D09-dsh-sandbox-demo/README.md)。
- **会话持久化、恢复与投影**（注册视图不写盘）：[D06](../D06-dsh-session-demo/README.md)、[D07](../D07-dsh-trajectory-probe-demo/README.md)。
- **真实模型 / 网络 / 宿主面**（本示例无任何外部调用）：`isolate` 常规用法 [C04](../C04-cordis-isolate-demo/README.md)，Web 宿主 [D18](../D18-dsh-web-host-demo/README.md)。

## 10 小结

- **scope 只有两条规则**：注册按 `scopeOf(ctx)` 归档、读时沿父链合成；事件按载体 key 沿父链向上放行。两条共用同一个 `scopeParents`，方向相反。
- **写一次、读多次**：注册是 `ctx.effect` 的副作用，dispose 自动回收；读永远不建层。
- **同名不是冲突**：只有落在不同 scope 层才允许共存；同一层重名仍然是错误。

兄弟示例：[D02 工具管线](../D02-dsh-tool-pipeline-demo/README.md)、[D05 Agent 循环](../D05-dsh-agent-loop-demo/README.md) / [D10 委派](../D10-dsh-subagent-demo/README.md)、[C04 isolate](../C04-cordis-isolate-demo/README.md)。
上一篇：[D16 · dsh 的流式性能与 token 统计示例](../D16-dsh-perf-metrics-demo/README.md) ｜ 下一篇：[D18 · 宿主与网关面：webserver 的四个座位 + typert 的两侧](../D18-dsh-web-host-demo/README.md)
