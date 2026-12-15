# D19 · 配置命名空间：settings 表单、schema 校验与 volatile 热重载

`@deepseek-ai/dsh-settings` 把配置项建模成 **namespace**，而 namespace 的身份是 **profile entry id**——一条配置行，不是一个包、也不是一个文件。示例用两个业务插件（`meter` / `greeter`）加一条对照行（`plain`）分开演示：什么行能变成 namespace、secret 怎么脱敏、volatile 写入为什么不重启、revision 怎么拒绝陈旧写入。装配走 `boot()`，写入走 `config-editor` + `settings`，全程离线、不需要 key。

> **先跑起来**
>
> ```bash
> cd examples/D19-dsh-settings-demo
> pnpm install
> pnpm start          # 打印八段：两个 namespace、secret redact、volatile、热重载 + 跑 8 条断言
> ```
>
> **学完你能** —— 用 dsh-settings 声明一个带 schemastery 校验的配置命名空间，并让它在运行中热重载。
> **前置** —— D01（boot 装配）；全程离线，不需要 key。

![D19 · 配置命名空间：身份是 profile entry id，不是一个包](diagrams/settings-namespace.svg)

交互版：[settings-namespace.html](diagrams/settings-namespace.html) · IR 源：[settings-namespace.architecture.json](diagrams/settings-namespace.architecture.json)

版本面：`dsh-settings` / `dsh-config-editor` / `dsh-app-boot` 均 `0.3.0-rc.2`，`@deepseek-ai/cordis 4.2.0`，`schemastery 3.20.0`（peer 声明 `~3.20.0`，已在 `pnpm-workspace.yaml` 放行）。源码摘录与 `文件:行号` 按本仓快照 `sources/deepseek-harness/packages/`；输出里的 `.dsh-home/…` 绝对路径随机器而异，其余 Node/Bun 逐行一致（实例身份用 `meter#1` 这类计数器，所以可比）。

## 0 知识点清单

本篇 十四 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | namespace 的身份是 profile entry id：根 Include + id 唯一 + ACTIVE + Config 含 volatile 字段 | 第 3 节 · `src/index.ts:74` |
| K2 | 字段标记直接读插件 `static Config`，不从 `describe()` 的投影反推 | 第 3 节 · `src/index.ts:44` |
| K3 | secret 跨 wire 只剩 `path` / `set`：值被删掉而不是替换成 `***` | 第 4 节 · `src/index.ts:106` |
| K4 | 脱敏只保护「值离开本进程」这条路径，宿主进程内的本地视图仍有值 | 第 4 节 · `src/index.ts:116` |
| K5 | volatile 写入是同一 fiber、同一实例，只提交值——不重建插件 | 第 5 节 · `src/index.ts:133` |
| K6 | revision 是读者视角的版本号：每次 `describe()` 重算，不持久化、重启归零 | 第 6 节 · `src/boot.ts:207` |
| K7 | 拿已消费的 revision 再写会被 `SettingsConflictError` 拒绝，不推进 revision | 第 6 节 · `src/index.ts:162` |
| K8 | `settings` 只允许改 volatile 字段，普通字段被点名拒绝 | 第 7 节 · `src/index.ts:184` |
| K9 | 普通字段只能走 `configEditor.edit`：entry 内重载——实例换新、fiber uid 不变 | 第 7 节 · `src/index.ts:211` |
| K10 | 路径写（`mutate`）只改点名的 volatile 节点，wire 看不到的 secret 不被顺手删掉 | 第 7 节 · `src/index.ts:195` |
| K11 | 写入期 fail-loud：schema 点名字段，patch 文件 / revision / 运行值都不动 | 第 8 节 · `src/index.ts:234` |
| K12 | 启动期 fail-loud：行没 ACTIVE 就由自管闸抛错，并复验一遍 schema | 第 8 节 · `src/boot.ts:187` |
| K13 | 写入目标是 `profileContext.patchPath`；层序决定「谁覆盖谁」 | 第 2 节 · `src/boot.ts:120` |
| K14 | 独立进程 fail-loud：两种非法场景都以非零退出码收场 | 第 8 节 · `src/index.ts:264` |

## 1 机制：namespace 是一条 profile entry 的 Config

类型只有一个字段（`settings/src/types.ts:7`）：`export type SettingsNamespace = Branded<'SettingsNamespace'>`。`describe()` 的 descriptor 带 `ns` / `schema` / `value` / `revision` / `applies`。一条 entry 要变成 namespace，四条必须**同时**成立：

| # | 条件 | 源码 |
|---|---|---|
| 1 | 是 profile 根 Include 树里的行 | `config-editor/src/index.ts:40` |
| 2 | id 在根 Include 里唯一（重复即过滤） | `config-editor/src/index.ts:39-44` |
| 3 | fiber ACTIVE，`runtime.Config` 是带 `toJSON` 的 schemastery schema | `settings/src/index.ts:304-310`、`:426-429` |
| 4 | schema 里至少一个 `.volatile()` 字段 | `settings/src/schema.ts:37-47`，调用点 `:307-309` |

两条推论：**同包挂两次、行 id 不同 → 两个 namespace**；**行 id 相同但包不同 → 两个都被唯一性过滤**。

## 2 装配：bundle 插行，profile 写值

**考点** —— K13

| 层 | 文件 | 作用 |
|---|---|---|
| 根清单 | `cordis.yml`（`[]`） | 项目自己的空清单 |
| 项目 patch | `cordis.patch.yml`（`[]`） | 与 D01 同形状，留空 |
| bundle（发行版） | `bundle/package.json` + `bundle/cordis.patch.yml` | 声明 `dsh.bundle.patch`，insert 五行 |
| profile（用户） | `.dsh-home/profiles/d19/cordis.patch.yml` | settings 的**写入目标** |

`loadProfileDirectory()` 读 profile 的 `dsh.profile.bundles`、从安装锚点解析 bundle 目录再读它的 patch（`app-boot/src/profile.ts:629-637`、`:678-713`）；示例用 `link:./bundle` 装进 `node_modules`，所以 bundle 里的插件与仓库内是同一份。insert 的头两行是宿主行：

```yaml
- insert:
    - id: config-editor
      name: '@deepseek-ai/dsh-config-editor'

    - id: settings
      name: '@deepseek-ai/dsh-settings'
```

出处：`examples/D19-dsh-settings-demo/bundle/cordis.patch.yml:13-18`

> 插件放 `bundle/plugins/` 而非 `src/`：patch 里的 `./plugins/meter.ts` 被 `anchorInsertedPluginNames()` 锚定到 **patch 所在目录**（`app-boot/src/index.ts:567-581`）。

装配入口比 D01 多一步——`settings` / `config-editor` 都 `static inject` 一个普通插件拿不到的 `profileContext`：

```ts
  const ctx = await boot(
    'd19-settings-demo',
    ROOT_CONFIG,
    patches,
    (root) => { root.provide('profileContext', profile) },
    pathToFileURL(DEMO_ROOT + '/').href,
  )
```

出处：`examples/D19-dsh-settings-demo/src/boot.ts:126-132`

`profileContext` 是启动器提供的宿主事实（`app-boot/src/profile-context.ts:15-30`），`prepare` 正好在 Loader 就位之后、配置行挂载之前运行（`app-boot/src/index.ts:1244-1247`）。写入目标是**一个 getter 的事实**：`documentPath` 一路转发到 `profileContext.patchPath`（`settings/src/index.ts:292`、`config-editor/src/index.ts:34`）；`configuration()` 再拆成 **base**（去掉 profile 覆盖后重新 compose）与 **user**（profile patch 里最后一条同 id 的 `config` 覆盖行）（`:49-70`）。

层序在源码里是明写的一段：

```ts
  const profile = profileContextOf(name)
  // 层序：项目 patch → bundle 层 → profile 层（用户层最后，胜出）。
  // [K13] 写入目标是 profileContext.patchPath 指向的那份 profile patch 文件；
  // 层序决定「谁覆盖谁」：bundle 决定有哪些行，profile 决定用户怎么覆盖。
  const patches = [
    ...loadOverlayPatches('d19-settings-demo', ROOT_PATCH),
    ...readProfilePatches('d19-settings-demo', profile),
  ]
```

出处：`examples/D19-dsh-settings-demo/src/boot.ts:118-125`（锚点 [K13] 在 :120）

**与 preset 的分工**：bundle 决定有哪些行，profile 决定用户怎么覆盖，preset 决定某个 agent 用哪些行。preset 的 `plugins` 行建在独立的 in-memory Loader 树里（`preset/agent-preset-registry/src/mount.ts:209`），不是 profile entry，**没有 namespace**；registry 自己还显式关掉了自动设置页（`:75`）。本示例不真装 preset（需 [D05](../D05-dsh-agent-loop-demo/README.md)、[D10](../D10-dsh-subagent-demo/README.md) 的 agent 树）。

## 3 场景①：什么行能变成 namespace（S1）

**考点** —— K1、K2

**装配**——`meter` 是观察对象；`greeter` 同构；`plain` 有 Config 但没有 volatile 字段，是故意放的对照：

```yaml
    # 业务行 A：数值 + 枚举的 volatile 字段，一个 secret 字段，一个普通字段。
    - id: meter
      name: './plugins/meter.ts'
      config:
        sampleIntervalMs: 1000
        mode: fast
        token: sk-d19-meter-demo-secret
        label: meter
```

出处：`examples/D19-dsh-settings-demo/bundle/cordis.patch.yml:20-27`

**驱动**——遍历整棵树，逐个问「它在 `describe()` 里吗」：

```ts
  const names = new Set(descriptors.map((descriptor) => String(descriptor.ns)))
  console.log('profile entries → namespace：')
  // [K1] namespace 的身份是 profile entry id：行在根 Include、id 唯一、fiber ACTIVE、
  // Config 里至少一个 volatile 字段——四条同时成立才有 namespace。
  for (const entry of ctx.loader.entries()) {
    const id = entry.options.id
    const reason = names.has(id)
      ? 'namespace'
      : entry.fiber?.runtime?.Config === undefined ? '无 Config → 无 namespace' : '无 volatile 字段 → 无 namespace'
    console.log(`  ${id.padEnd(14)} ${stateNameOf(ctx, id).padEnd(7)} ${reason}`)
  }
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:72-82`（锚点 [K1] 在 :74）

字段标记（`sampleIntervalMs[volatile] … label[ordinary]`）直接读插件的 `static Config`，不从 `descriptor.schema` 反推：

```ts
/** schema 的字段标记（来自插件 static Config 本身，不是表单投影）。 */
// [K2] 字段标记直接读插件 static Config，不从 describe() 的投影反推——
// 投影是 volatile-only 的，反推不出哪些字段是 volatile。
function fieldMarks(schema: z | undefined): string {
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:43-46`（锚点 [K2] 在 :44）

**实测**：

```text
profile entries → namespace：
  include        ACTIVE  无 Config → 无 namespace
   …（略）
  meter    revision=0 applies=live autoGenerate=true
  greeter  revision=0 applies=live autoGenerate=true
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 6–15 行）

**机制**——`plain` 被跳过是因为 `volatileForm()` 找不到 volatile 字段就返回 `undefined`（`schema.ts:37-47`）；三个宿主行没有 `runtime.Config`。

## 4 场景②：secret 跨 wire 只剩 path / set（S2）

**考点** —— K3、K4

**装配**——`meter` 的 Config 四种字段，`token` 带 `role('secret')`：

```ts
export interface Config {
  /** 采样间隔（毫秒）。 */
  sampleIntervalMs: Volatile<number>
  /** 采样模式，枚举。 */
  mode: Volatile<'fast' | 'idle'>
  /** 上游 token：secret，不进任何跨 wire 视图。 */
  token: Volatile<string | undefined>
  /** 普通字段：不参与热更新。 */
  label: string
}
```

出处：`examples/D19-dsh-settings-demo/bundle/plugins/meter.ts:28-37`

**驱动**——同一份数据取两遍：`describe({ redactSecrets: true })` 的投影，与本地未脱敏视图对照。

脱敏那一路只报槽位、不报值：

```ts
  // [K3] secret 跨 wire 只剩 path/set：值被删掉而不是替换成 ***，
  // 槽位照报（set=false 也报），表单才能画 write-only 输入框。
  const redacted = ctx.settings.describe({ redactSecrets: true })
  for (const descriptor of redacted) {
    const value = descriptor.value as Record<string, unknown>
    const slot = descriptor.secrets?.find((secret) => secret.path.join('.') === 'token')
    console.log(`  ${String(descriptor.ns).padEnd(8)} value=${JSON.stringify(value)} secrets=${JSON.stringify(descriptor.secrets)}`)
    expect(`${String(descriptor.ns)} 的 value 不含 token`, !('token' in value))
    expect(`${String(descriptor.ns)} 报出 token 槽位且 set=true`, slot?.set === true)
  }
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:106-115`（锚点 [K3] 在 :106）

对照的本地视图仍有值——脱敏只保护「值离开本进程」这条路：

```ts
  // [K4] 脱敏只保护「值离开本进程」这条路径：宿主进程内的未脱敏视图仍有值。
  const local = ctx.settings.describe().find((descriptor) => descriptor.ns === 'meter')
  const token = (local?.value as Record<string, unknown> | undefined)?.['token']
  console.log(`  未脱敏的本地视图（宿主进程内）：token 存在=${typeof token === 'string' && token.length > 0}`)
  expect('脱敏是可观测的：本地视图仍有值，redactSecrets 视图没有', typeof token === 'string' && token.length > 0)
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:116-120`（锚点 [K4] 在 :116）

**实测**：

```text
  meter    value={"sampleIntervalMs":1000,"mode":"fast"} secrets=[{"path":["token"],"set":true}]
  ✓ meter 的 value 不含 token
   …（略）
  未脱敏的本地视图（宿主进程内）：token 存在=true
  ✓ 脱敏是可观测的：本地视图仍有值，redactSecrets 视图没有
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 25–32 行）

**机制**——`role('secret')` 只在**值离开本进程**时生效（`settings/src/redact.ts:106`）：object 属性总是枚举，`dict` / `array` 里的 secret 只在值存在处报出（`:51-77`）；schema 里的 secret 默认值也被删（`schema.ts:19-31`）。

**诚实边界**：脱敏只保护跨 wire 的读数，持久化的仍是完整 config——secret 明文写在 profile 的 `cordis.patch.yml` 里（场景③「写入目标」可见 `token: sk-d19-meter-demo-secret`）。真密钥应走凭据服务（[D13](../D13-dsh-storage-demo/README.md)），本示例的 token 是假值。

## 5 场景③：volatile 写入 = 同一 fiber、同一实例，只提交值（S3）

**考点** —— K5

**装配**——与场景①同一棵树；写入目标就是 `profileContext.patchPath`。

**驱动**——带 revision 写 `sampleIntervalMs`，再比 fiber 对象与快照：

```ts
  // [K5] volatile 写入是「同一 fiber、同一实例，只提交值」：不重建插件、不重挂载 entry。
  await ctx.settings.update('meter', { sampleIntervalMs: 250 }, revisionBefore)

  const after = ctx.meter.snapshot()
  const revisionAfter = revisionOf(ctx, 'meter')
  console.log(`after : fiber uid=${after.fiberUid} instance=${after.instanceId} revision=${revisionAfter} ${ctx.meter.report()}`)
  console.log(`  loader entry.fiber 仍是同一对象：${entry.fiber === fiberBefore}`)
  console.log(`  loader/volatile-update：${after.volatileUpdates} 次，paths=${JSON.stringify(after.lastVolatilePaths)}`)
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:133-140`（锚点 [K5] 在 :133）

**实测**：

```text
before: fiber uid=5 instance=meter#1 revision=0 [meter] interval=1000ms mode=fast label=meter token=<set>
after : fiber uid=5 instance=meter#1 revision=1 [meter] interval=250ms mode=fast label=meter token=<set>
   …（略）
  ✓ 活引用已提交：1000 → 250
  ✓ revision 递增：0 → 1
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 35–43 行）

**机制**——链路是 `settings.update(ns, patch, expected)`（`settings/src/index.ts:348`）→ `write()`：`projectForm` 出 volatile 视图、合并、`cloneJsonShaped`（`:378-424`）→ `configEditor.edit()`（`config-editor/src/index.ts:87`）：先 `resolveConfig(next)` 校验（`:103`），再就地改 YAML、`writeFileAtomic`、`reconcileProfilePatches`（`:110-148`）→ Loader `Entry.update`（`vendor/loader/src/config/entry.ts:162`）：`equalExceptVolatile()` 判定差异只在 volatile 字段（`config/diff.ts:43`），`_commitVolatile()` 把值写进活引用并发 `loader/volatile-update`（`entry.ts:178-205`）。

`equalExceptVolatile()` 的口径是「schema 声明为 volatile 的字段，在固定对象路径上视为相等」；`!!js` 表达式、未知字段、递归 backedge、非 schemastery schema 仍按 raw 严格比较（`config/diff.ts` 顶部注释 + `entry.ts:149-153`）。所以 volatile 字段是活引用 `Volatile<T>`，读值要 `.get()`；**volatile 更新不调用 `apply()`**，派生状态要在 `loader/volatile-update` 里自行失效（`llm-deepseek` 等真实包都注册了它）。

## 6 场景④：revision 是读者视角的版本号（S4）

**考点** —— K6、K7

**装配**——同前；`meter` 的 revision 已被场景③推到 1。

**驱动**——用一个已消费的 revision 连写两次：

```ts
  const stale = revisionOf(ctx, 'meter')
  // [K7] revision 是读者视角的版本号：拿已消费的 revision 再写会被 SettingsConflictError 拒绝，
  // 被拒绝的写入既不改文件也不推进 revision。
  await ctx.settings.update('meter', { mode: 'idle' }, stale)
  console.log(`  先用 revision=${stale} 写 mode=idle → 现在 revision=${revisionOf(ctx, 'meter')}`)
  try {
    await ctx.settings.update('meter', { mode: 'fast' }, stale)
    expect('旧 revision 的第二次写入应被拒绝', false)
  } catch (error) {
    const conflict = error as SettingsConflictError
    console.log(`  ${conflict.name} code=${conflict.code} expected=${conflict.expected} actual=${conflict.actual}`)
    console.log(`  ${conflict.message}`)
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:161-172`（锚点 [K7] 在 :162）

revision 本身怎么来的——每次 `describe()` 重算，不是文件 mtime：

```ts
/** 当前 namespace 的 revision（`describe()` 按 raw 配置重新计算）。 */
// [K6] revision 是读者视角的版本号：每次 describe() 按 raw entry config 重算，
// 不是文件 mtime、不跨进程持久化，重启从 0 开始。
export function revisionOf(ctx: Context, ns: string): number {
  const row = ctx.settings.describe().find((descriptor) => descriptor.ns === ns)
  if (row === undefined) throw new Error(`namespace "${ns}" 不在 describe() 里`)
  return row.revision
}
```

出处：`examples/D19-dsh-settings-demo/src/boot.ts:206-213`（锚点 [K6] 在 :207）

**实测**：

```text
  SettingsConflictError code=SETTINGS_CONFLICT expected=1 actual=2
  settings namespace "meter" changed since it was read (expected revision 1, now 2)
   …（略）
  ✓ 被拒绝的写入没有推进 revision
  ✓ mode 仍是第一次写入的 idle
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 57–62 行）

**机制**——revision 是**每个 namespace、每次 `describe()` 重算**的单调版本号，输入只有三样（`settings/src/index.ts:311-315`）：`JSON.stringify([fiber.uid, schema.toJSON(), entry.options.config ?? {}])` 与上一次的 raw 比较，变化才 +1。它是 **raw entry config** 的版本号（外加 fiber uid 与 schema 形状）；`write()` 成功后再调一次 `describe()`（`:423`），所以改变 raw 配置的写入让 revision +1，写回同样的值不算变化；`expectedRevision` 不一致抛 `SettingsConflictError`（`:394-396`），带 `code = 'SETTINGS_CONFLICT'`、`expected`、`actual`（`:44-64`）；变化时发 `settings/document-updated(ns, revision)`（`types.ts:66-76`，触发点 `:316-318`、`:334-339`）。

## 7 场景⑤：三档热更新边界（S5）

**考点** —— K8、K9、K10

**装配**——同前；同时用 `meter` 与 `greeter` 的 `label`（普通字段）。

**驱动**——先用 settings 写普通字段（应被拒），再用路径写保住 wire 看不到的 secret：

```ts
  // [K8] settings 只允许改 volatile 字段：普通字段被点名拒绝（不是静默忽略）。
  try {
    await ctx.settings.update('meter', { label: 'renamed' })
    expect('settings 应拒绝普通字段', false)
  } catch (error) {
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:184-188`（锚点 [K8] 在 :184）

```ts
  const revisionBefore = revisionOf(ctx, 'meter')
  // [K10] 路径写（mutate）只改点名的 volatile 节点：wire 看不到的 secret 不会被顺手删掉。
  await ctx.settings.mutate('meter', [{ op: 'set', path: ['sampleIntervalMs'], value: 500 }], revisionBefore)
  const yaml = readProfilePatch(demo.profile)
  const redacted = ctx.settings.describe({ redactSecrets: true }).find((descriptor) => descriptor.ns === 'meter')
  console.log(`  路径写 sampleIntervalMs=500 → revision=${revisionOf(ctx, 'meter')}，redacted 视图=${JSON.stringify(redacted?.value)}`)
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:194-199`（锚点 [K10] 在 :195）

再走完整配置路径改 `greeter` 的普通字段：

```ts
  console.log('  改 greeter 的普通字段 label（settings 不允许，走 configEditor.edit 的完整配置路径）…')
  // [K9] 普通字段只能走 configEditor.edit 的完整配置路径：Loader 走普通 update、
  // entry 内重载——实例换新、fiber uid 不变。
  await ctx.configEditor.edit(greeterEntry, (current) => ({ ...current, label: 'greeter-v2' }))
  const greeterAfter = ctx.greeter.snapshot()
  console.log(`  greeter: fiber uid ${greeterBefore.fiberUid} → ${greeterAfter.fiberUid}，实例 ${greeterBefore.instanceId} → ${greeterAfter.instanceId}，revision ${greeterRevision} → ${revisionOf(ctx, 'greeter')}`)
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:210-215`（锚点 [K9] 在 :211）

**实测**：

```text
  settings.update({ label }) → Config field "label" is not volatile
  ✓ 普通字段被点名拒绝（不是 volatile）
```

```text
  greeter: fiber uid 6 → 6，实例 greeter#1 → greeter#2，revision 0 → 1
  ✓ 普通字段改动换掉了插件实例（entry 重载）
  ✓ fiber uid 未变：是 entry 内重载，不是整个 ctx 重建
  ✓ 新值已生效
  ✓ 另一个 namespace（meter）完全没被牵连
```

**机制**——这是「热重载」与「重启」之间的**第三档**：volatile 写入不重建（同一 fiber、同一实例，只 commit 值）；普通字段只能走 `configEditor.edit()`，Loader 走普通 update、**entry 内重载**——实例换新、fiber uid 不变，旧实例的 listener 随 fiber 回收。附带边界：volatile 候选非法时 `_commitVolatile()` 只 log warning 并保留旧值（`entry.ts:174-179`，所以写入期 fail-loud 得靠 `resolveConfig()` 提前拦）；listener 抛错不影响 update，值已提交（`:194-198`）。

## 8 场景⑥：fail-loud 的四个时刻（S6 + S7）

**考点** —— K11、K12、K14

**装配**——`profile/cordis.broken.patch.yml` 把 `sampleIntervalMs` 写成字符串 `quickly`，作为启动期夹具。

**驱动**——进程内写两次非法值：

```ts
  // [K11] 写入期 fail-loud：schema 点名字段，patch 文件 / revision / 运行值三者都不动。
  for (const [label, patch, field] of [
    ['枚举外', { mode: 'turbo' }, 'mode'],
    ['类型错', { sampleIntervalMs: 'soon' }, 'sampleIntervalMs'],
  ] as const) {
    try {
      await ctx.settings.update('meter', patch, revisionBefore)
      expect(`${label}的写入应被拒绝`, false)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const compact = message.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).join(' / ')
      console.log(`  ${label} → ${compact}`)
      expect(`${label}错误点名字段 ${field}`, message.includes(field))
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:234-246`（锚点 [K11] 在 :234）

启动期的自管闸在 `src/boot.ts` 的 `assertEntriesActive()`：

```ts
export function assertEntriesActive(ctx: Context, ids: readonly string[]): void {
  const problems: string[] = []
  for (const id of ids) {
    if (isActive(ctx, id)) continue
    const entry = entryOf(ctx, id)
    let detail = entry === undefined ? 'entry 不存在' : `fiber state=${stateNameOf(ctx, id)}`
    // [K12] 启动期 fail-loud：行没 ACTIVE 就抛，并在抛之前用 resolveConfig 复验一遍，
    // 好让 schema 的错误文案点名字段（app-boot 对本地可选行只 warn）。
    try {
```

出处：`examples/D19-dsh-settings-demo/src/boot.ts:181-189`（锚点 [K12] 在 :187）

S7 走独立进程：同一个入口换 `--scenario=` 起子进程。

```ts
/** 起一个独立进程跑同一入口的某个场景。 */
// [K14] 独立进程 fail-loud：两种非法场景（启动期 / 写入期）都以非零退出码收场。
function runChild(scenario: string): ChildRun {
```

出处：`examples/D19-dsh-settings-demo/src/index.ts:263-265`（锚点 [K14] 在 :264）

**实测**（进程内 S6，再是独立进程 S7）：

```text
  类型错 → invalid config: / - $.sampleIntervalMs expected number but got soon (at sampleIntervalMs)
  ✓ 类型错错误点名字段 sampleIntervalMs
  ✓ patch 文件未被改动
  ✓ revision 未变
  ✓ 运行值未变（仍 ACTIVE）
```

```text
  $ <runtime> src/index.ts --scenario=invalid-startup
  d19-settings-demo: warning: 1 entry did not activate
   …（略）
  ✓ 非法配置启动：退出码非 0
  ✓ 非法配置启动：输出点名 sampleIntervalMs
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 92–100 行）

```text
  $ <runtime> src/index.ts --scenario=reject-write
  FATAL: invalid config:
   …（略）
  ✓ 非法写入：退出码非 0
  ✓ 非法写入：输出点名 mode
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 102–107 行）

**机制**——Config 不是文档，是**执行点**，四个时刻：

- **启动期**：Loader 激活一行前调 `fiber.resolveConfig()`，拒绝则该行 FAILED。`boot()` 的审计只认全局 required 的十个行 id（`app-boot/src/index.ts:966-977`），本地行只 warn（`:1173-1187`）——本示例不吃这份宽容，见上面的自管闸。
- **写入期**：`edit()` 碰文件前先 `resolveConfig(next)`（`config-editor/src/index.ts:103`）；`settings` 另有两道——`mutate` 路径必须落在 volatile 节点下（`:388-390`）、合并后的 `next` 不许夹带非 volatile 字段（`:400-409`）。
- **展示期**：`describe()` 的 `schema` 是 volatile-only 投影（`schema.ts:19-47`），标记与 secret 的 `default` / `required` 都被删——**不能**反推哪些字段是 volatile。
- **写入值形状**：`cloneJsonShaped()` 只收 JSON 数据，`Date` / `Map` / `BigInt` / 循环引用 / `undefined` 数组项都被拒（`:134-166`）。

## 9 运行

```bash
cd examples/D19-dsh-settings-demo
pnpm install
pnpm start                              # Node：全部场景，退出 0
pnpm run start:bun                      # Bun：全部场景，退出 0
pnpm start --scenario=invalid-startup   # 只跑「非法配置启动」：退出 1，点名 sampleIntervalMs
pnpm start --scenario=reject-write      # 只跑「非法写入」：退出 1，点名 mode
pnpm run typecheck / pnpm test / pnpm run test:bun
```

实测输出（Node 26.13.1 / Bun 1.4.5：除 pnpm 回显与首行 `runtime = …` 外逐行一致）= 下面三行前导 + 第 3～8 节各段实测 + 末行 `D19_SETTINGS_OK`： （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

```text
runtime = node v26.13.1
profile = /Users/han/codingx/dsh-lab/examples/D19-dsh-settings-demo/.dsh-home/profiles/d19
write target = /Users/han/codingx/dsh-lab/examples/D19-dsh-settings-demo/.dsh-home/profiles/d19/cordis.patch.yml
```

测试两条命令各八条用例，均 8 pass / 0 fail（耗时逐次变化，按行去掉 ms）：

```text
✔ S1 namespace 数量与身份：两个 profile entry → 两个 namespace
✔ S2 redact：secret 字段只剩 path/set，无值
✔ S3 volatile 写入：同一 fiber、同一实例，revision 递增
✔ S3b revision 冲突：陈旧 revision 被 SettingsConflictError 拒绝
✔ S5 普通字段：settings 拒绝；configEditor 改动 → entry 重载
✔ S6 fail-loud（写入期）：schema 点名字段，文件与 revision 不动
✔ S6b fail-loud（启动期）：loader 拒绝该行，启动审计抛错并点名字段
✔ S7 写入持久化：reset:false 复用 profile 时 user 层还在，revision 重启归零
ℹ pass 8
ℹ fail 0
```

单独跑失败路径时 `pnpm start --scenario=…` 自己返回 1（末尾多一行 `ELIFECYCLE`）。全量跑时 S7 真起两个子进程（Node / Bun 各自入口），打印用中性 `<runtime>` 前缀让双运行时可比，栈帧由 `compact()` 折叠。

## 10 文件与验证

```text
D19-dsh-settings-demo/
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 依赖（bundle 走 link:./bundle）、peer 放行、只做类型检查
├── cordis.yml / cordis.patch.yml    # 都是 []
├── bundle/                          # 发行版层：package.json 声明 dsh.bundle.patch
│   ├── cordis.patch.yml             # insert 五行：config-editor / settings / meter / greeter / plain
│   └── plugins/{meter,greeter,plain}.ts
├── profile/                         # profile 骨架：每次 start 复制到 .dsh-home
│   ├── package.json                 # dsh.profile.bundles: ["d19-settings-bundle"]
│   ├── cordis.patch.yml             # 写目标骨架（[]）
│   └── cordis.broken.patch.yml      # 启动期 fail-loud 夹具
├── src/{boot,index,settings.test}.ts
└── .dsh-home/                       # gitignore；每次 start 从 profile/ 重置
```

对照：七个场景 ↔ `src/settings.test.ts` 八个用例（S4 的断言在 `S3b`、S7 启动期断言在 `S6b`，另有一条「S7 写入持久化」补 demo 没做的重启）。
反向变红验证过四次：`token` 去掉 `.role('secret')` → S2 红；`mode` 放宽成 `z.string()` → S6 红；`broken.patch.yml` 的 `sampleIntervalMs` 改合法数字 → S6b 红；去掉 `.volatile()` → S3 红。

跑完 `.dsh-home/profiles/d19/cordis.patch.yml` 里能看到本机写入的 user 行（场景③会打印它），下次 `pnpm start` 又从 `profile/` 重置；要看跨进程的写入持久化，用 `bootSettingsDemo({ reset: false })` 复用同一 profile。

## 11 延伸阅读

settings 与 config-editor 的源码：[settings 包](../../sources/deepseek-harness/packages/settings/settings/src/index.ts) 与 [config-editor](../../sources/deepseek-harness/packages/boot/config-editor/src/index.ts)；装配层见 [D01 篇](../D01-dsh-boot-demo/README.md)；凭据与结构化状态见 [D13 篇](../D13-dsh-storage-demo/README.md)。

## 12 本篇不覆盖

- **不真装 preset / bundle 发布流程**：preset 需要 agent 服务树（[D05](../D05-dsh-agent-loop-demo/README.md)、[D10](../D10-dsh-subagent-demo/README.md)）；bundle 安装、版本兼容与 `plugin-manager` 属产品外壳。
- **不挂 `dsh-hmr` 文件监听**：热更新来自 `config-editor` 主动 `reconcileProfilePatches()` + Loader 的 volatile 提交，不是「改文件 → watcher → reload」；`hmr` 只把写入与其它配置操作串行化（`config-editor/src/index.ts:151-153`）。
- **不覆盖 home patch / 命令行 overlay 的优先级**：只演 profile 层，被高优先层覆盖的写会被拒（`:136-140`），只提不演。
- **不覆盖嵌套 Include 的 entry**：上游限制是「只有 profile 根 Include 且 id 唯一的行可编辑」（`config-editor/src/index.ts:39-44`）。
- **不覆盖 settings 的 UI 面**：`autoGenerate`、`configure({ auto: false })`、`settings-controller` / Remote 投影只提契约，不做界面。
- **不覆盖凭据存储与加密**：`role('secret')` 只是 wire 脱敏，写入仍是明文 YAML；密钥走 [D13](../D13-dsh-storage-demo/README.md)。
- **不覆盖非 volatile 字段的正常编辑**：`settings` 明确拒绝，只能走 `config-editor.edit()` 并接受重挂载（场景⑤）；配置层分层与 fail-loud 装配见 [D01](../D01-dsh-boot-demo/README.md)。
- **不覆盖真实模型**：全程离线，不需要任何 key。

## 13 小结

- **namespace = profile entry id**：一条配置行的身份，不是包也不是文件；四条成立条件见第 1 节。
- **schema 校验有四个时刻**：启动、写入、展示、写入值形状（第 8 节）。
- **revision 是读者视角的 raw 配置版本号**：成功写入 +1，陈旧值写入抛 `SettingsConflictError`，不持久化、重启归零。
- **volatile 写入是第三档热更新**：同一 fiber、同一实例，只 commit 值并发 `loader/volatile-update`；普通字段走 entry 内重载。
- **secret 脱敏是 wire 契约**：值不出现，只留 `{path,set}`；`mutate` 路径写为「只拿到 redacted 视图的调用方」准备，避免整段 replace 静默删掉 secret。
上一篇：[D18 · 宿主与网关面：webserver 的四个座位 + typert 的两侧](../D18-dsh-web-host-demo/README.md) ｜ 下一篇：[D20 · 三条可靠性策略：重试、超时、压缩](../D20-dsh-reliability-demo/README.md)
