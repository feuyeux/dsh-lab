# C08 · Cordis 的 include 与 patches 示例

公共配置拆到子清单、父清单按需覆盖——这是配置复用的基本操作。rc.15 起 `@cordisjs/include` 与 `@cordisjs/spec` 重写：**每一层 Include 只拥有自己文件里的声明**，`id` 不再拼 `父:子` 前缀；`patches` 仍是「只改加载后的树，不改子文件」；运行时 `update()` 会排 journal 并写回**拥有该行的那个文件**。

本示例用四个场景把边界讲清：跨文件怎么定位、patches 的三条语义、写回落到哪个文件、子文件被删/恢复后冲突怎么算。全程离线，不需要 key。

> **先跑起来**
>
> ```bash
> cd examples/C08-cordis-include-patches-demo
> pnpm install
> pnpm start          # 四个场景依次跑完，末行 C08_INCLUDE_PATCHES_OK
> pnpm run start:bun
> ```
>
> **学完你能** —— 说清一份 `cordis.yml` 如何 include 子清单、patches 为什么不会写进子文件、运行时改一行会落到哪个文件，以及文件被删后内存改动如何保留。
> **前置** —— [C05 篇](../C05-cordis-loader-demo/README.md)（Spec / group / 配置层 inject）；全程离线。

> **引用口径**：本篇源码摘录与行号对应本仓上游快照 `sources/cordis` v4.0.0-rc.15（`packages/spec/src` 与 `packages/include/src`），与示例锁定版本 `cordis 4.0.0-rc.15` 一致。

## 1 机制：两层 Include、两棵视图、一条写回路径

- **根清单** [cordis.yml](cordis.yml) 只有一行 `base`：`name: '@cordisjs/include'`，`config.path` 指向 `profiles/base.yml`，`config.patches` 是覆盖规则。
- **子清单** [profiles/base.yml](profiles/base.yml) 声明 `welcome`、`notify-group`（`@cordisjs/group` + `config: !!raw`）、`debug-log`、`digest`。
- **两层 Include 各自持有一张 `_specs` 表**：`root.resolve('base')` 命中根清单的 include 行；`root.resolve('welcome')` **失败**，因为 welcome 归子 Include 管。要跨文件定位，先拿到子 Include 实例，再 `base.resolve('welcome')`。
- **patches 只存在内存**：`applyPatches()` 在读取文件后、建 Spec 前套用；它不会进入 journal，也不会写回子文件。
- **写回按 owner 路由**：`base.update('digest', …)` 把改动记到子 Include 的 journal，`settle()` 时只重写 `profiles/base.yml`；根文件一个字节不动。

![C08 · include 与 patches：两层清单、三条覆盖规则](diagrams/include-code-map.svg)

读图指引：左列是根清单与 patches，右列是子清单；中间是 `@cordisjs/include` 把文件读成声明树的两层实例。交互版：[include-code-map.html](diagrams/include-code-map.html) · IR 源：[include-code-map.architecture.json](diagrams/include-code-map.architecture.json)

补丁的三条语义（场景②逐一验证）：

| patch 写法 | 语义 | 落点 |
|:--|:--|:--|
| `{ id, config }` | 按键覆盖目标行的配置 | 只在内存树；子文件不变 |
| `{ id, insert: [...] }` | 往目标 group 插入新行 | 只在内存树；子文件不变 |
| `{ id, name, disabled }` | 先校验 `name` 与目标行一致，不一致整条跳过 | 防呆，不误伤 |

## 2 场景①：每层 Include 只管自己的声明

**装配**——[cordis.yml](cordis.yml) 只有一行 include；子清单里的 `notify-group` 用 `@cordisjs/group` 声明，`config` 必须标 `!!raw`：

```yaml
- id: notify-group
  name: '@cordisjs/group'
  config: !!raw
    - id: email
      name: ../src/plugins/notifier.ts
      disabled: !!js false
```

**驱动**——分别从根 Include 和子 Include 解析同一批 id：

```ts
const root = ctx[Spec.hostKey] as Include
const base = includeOf(ctx, 'base')
root.resolve('base')      // ✓
root.resolve('welcome')   // ✗（不归根 Include 管）
base.resolve('welcome')   // ✓
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 6–14 行）：

```text
=== ① include：每层 Include 拥有自己的声明 ===
  根清单的 Include：cordis.yml
  root.resolve('base')    ✓ 命中（根清单里的一行）
  root.resolve('welcome') ✗ 失败：welcome 不归根 Include 管
  子清单的 Include：base.yml
  base.resolve('welcome') ✓ 命中（子清单里的一行）
```

**机制**——子文件里的相对 `name`（`../src/plugins/notifier.ts`）按 `profiles/` 解析，不是根目录；`id` 在整棵树里仍要求唯一，但不再自动加 `<include>:<local>` 前缀。

## 3 场景②：patches 不改子文件

**装配**——根清单的 `patches` 三条（改字段 / 插行 / name 防呆）：

```yaml
patches:
  - id: welcome
    config:
      channel: slack
  - id: notify-group
    insert:
      - id: webhook
        name: ../src/plugins/notifier.ts
        config:
          channel: hook
  - id: email
    name: ./src/plugins/wrong-plugin.ts
    disabled: true
```

**驱动**——先读磁盘与运行树，再手改子文件并 `refresh()`，最后恢复：

```ts
out(`磁盘：channel=${readChannel(welcomeBlock)}`)
out(`运行树：channel=${treeChannel(base, 'welcome')}`)
await writeFile(paths.base, beforeDisk.replace('channel: console', 'channel: manual'))
await base.refresh()
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 16–25 行）：

```text
=== ② patches：父清单在不改子文件的前提下，覆盖树里的配置 ===
  磁盘 profiles/base.yml：channel=console
  运行树里的实际配置：     channel=slack
  磁盘 profiles/base.yml：子行=[email]（无 webhook）
  运行树 notify-group：    webhook 行 存在（只活在内存树里）
  实际 name 是 ../src/plugins/notifier.ts → 整条 patch 跳过，email 仍为 ACTIVE
```

**机制**——每次 `refresh()` 都重新读文件、重新套 patches，所以父清单永远赢；patches 的插入行只活在内存树里，不会写进子文件。

![patches：改字段 / 加行 / name 防呆的三条路径](diagrams/delete-merge.svg)

读图指引：三条 patch 各自命中一个目标行；改字段与加行只改内存树，name 不一致的那条整条跳过。交互版：[delete-merge.html](diagrams/delete-merge.html) · IR 源：[delete-merge.architecture.json](diagrams/delete-merge.architecture.json)

## 4 场景③：运行时写回只落子文件，`!!js` 标签保留

**装配**——子清单里 `digest` 是一行普通声明，`debug-log` 的 `disabled` 是 `!!js true`，`email` 的 `disabled` 是 `!!js false`。

**驱动**——只改 digest 一行，等写回完成：

```ts
base.update('digest', { disabled: true })
await base.settle()
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 27–33 行）：

```text
=== ③ 运行时写回与 !!js：改子清单的一行，只写回它自己的文件 ===
  执行：base.update('digest', { disabled: true }) + base.settle()
  插件生命周期：    digest 已卸载（dispose）
  cordis.yml：      字节未变
  profiles/base.yml：已重写，digest 行新增 disabled: true（注释 10 处 → 0 处）
  !!js 标签保留：   debug-log 仍是 disabled: !!js true，email 仍是 disabled: !!js false
  求值时机：        只在加载时算一次（email 仍 ACTIVE，没有被 truthy 对象误禁）
```

**机制**——`Include.update()` 把改动记进子 Include 的 journal，`settle()` 触发 `_write()`：只重写拥有该 id 的文件；`!!js` 表达式在写回时保留标签，不会把求值结果写死。**注意**：整份 YAML 会被重新 dump，注释不会保留（上面的「10 处 → 0 处」就是证据）——这是当前实现的取舍。

## 5 场景④：子文件被删/恢复——改动留内存，回来后 file wins

**装配**——沿用场景③的子清单。

**驱动**——删文件并 `refresh()`，在缺失状态下 update 两行，再从外部放回一份改过 email 的文件并 `refresh()`：

```ts
await rm(paths.base)
await base.refresh()
base.update('email', { config: { channel: 'from-memory' } })
base.update('digest', { config: { channel: 'after-delete' } })
await base.settle()
await writeFile(paths.base, externalFile)
await base.refresh()
await base.settle()
```

**实测**（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 35–43 行）：

```text
=== ④ 删掉子文件：不崩溃、改动留内存，文件回来后以文件为准 ===
  1) 删除 profiles/base.yml 并 refresh()：不抛错，welcome 仍为 ACTIVE
  2) 文件缺失时 update 两行 + settle()（文件存在=false）：
     内存树：email.channel=from-memory，digest.channel=after-delete
  3) 外部放回 profiles/base.yml（别人把 email.channel 改成了 from-file），再 refresh()：
     - email.channel  = from-file  ← 冲突键：file wins，内存的 from-memory 被丢弃（插件已按 from-file 重启）
     - digest.channel = after-delete  ← 无冲突键：自动补写回磁盘（磁盘核对=after-delete）
```

**机制**——文件缺失时 `Include._write()` 只打 warning、保留 journal；文件回来后 `reconcile()` 逐 id 比较「内存 journal」与「文件」：同一 key 冲突时文件赢，未冲突的改动自动补写回磁盘。

![load / refresh / write：三步各自的输入与落点](diagrams/load-steps.svg)

读图指引：第一步 read + parse，第二步套 patches 建 Spec 树，第三步把 journal 写回 owner 文件；文件缺失时第三步保留 journal，等下一次 refresh 再合并。交互版：[load-steps.html](diagrams/load-steps.html) · IR 源：[load-steps.architecture.json](diagrams/load-steps.architecture.json)

## 6 运行

```bash
cd examples/C08-cordis-include-patches-demo
pnpm start             # Node：四个场景，跑完还原 profiles/base.yml
pnpm run start:bun     # Bun 下输出一致
pnpm run test          # 5 条断言（含真实子进程入口）
pnpm run typecheck
```

完整双运行时输出见 [runtime/out-node.txt](runtime/out-node.txt) 与 [runtime/out-bun.txt](runtime/out-bun.txt)。

## 7 文件与验证

```text
C08-cordis-include-patches-demo/
├── cordis.yml                  # 根清单：include base + patches
├── profiles/base.yml           # 子清单：welcome / notify-group / debug-log / digest
├── src/index.ts                # 四个场景 + 源码树辅助函数
├── src/index.test.ts           # 每个场景一条断言 + 子进程入口
└── src/plugins/notifier.ts     # 只发 notifier/event 的观察插件
```

## 8 延伸阅读

- **Spec / group / 配置层 inject**：[C05 篇](../C05-cordis-loader-demo/README.md)。
- **`Include` 的完整实现**：[packages/include/src/index.ts](../../sources/cordis/packages/include/src/index.ts)。
- **`Spec` 的声明生命周期**：[packages/spec/src/index.ts](../../sources/cordis/packages/spec/src/index.ts)。

## 9 本篇不覆盖

- **HMR 原位替换**：[C06 篇](../C06-cordis-hmr-demo/README.md)。
- **`ctx.use()` 四种插件形态**：[C07 篇](../C07-cordis-context-derive-demo/README.md)。
- **isolate 命名域**：[C04 篇](../C04-cordis-isolate-demo/README.md)。

## 小结

`include` 把 YAML 文件读成声明树：每层 Include 只拥有自己的声明，跨文件要拿对应实例；`patches` 只改内存树、不改子文件；运行时 `update()` 按 owner 写回拥有该行的文件，`!!js` 保留标签但注释会丢；文件缺失时改动留内存，回来后冲突键 file wins、无冲突键自动补写。

上一篇：[C07 · Context 派生](../C07-cordis-context-derive-demo/README.md) ｜ 下一篇：[C09 · 用 cordis 写一个小应用](../C09-cordis-app-demo/README.md)
