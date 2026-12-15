# D13 · dsh 的存储示例

「把东西存下来」在 dsh 里不是一个存储，而是四种归属不同的状态设施（设施、核心 API 与验证点见第 1 节表）。全部场景离线、不需要 key；S5 的会话 turn 由自带的脚本化适配器播种（在 `cordis.patch.yml` 里声明，boot 后全程在位，代码里没有一处 `ctx.plugin()`）。

一条纪律贯穿四种设施：**引用而不是内容**——日志里出现的是 id / ref / 名字，真实字节在各自后端里；因此会话日志可以安全分享，而敏感内容仍受授权保护。

Node 与 Bun 输出除首行 runtime 标识外逐行一致（附件 id 是 sha256，天然确定）。

> **先跑起来**
>
> ```bash
> cd examples/D13-dsh-storage-demo
> pnpm install
> pnpm start          # 打印五段：存储域、附件、凭据、引用
> ```
>
> **学完你能** —— 说清 dsh 的四归属（storage / attachment / credentials / file-reference）各管什么、落在哪。
> **前置** —— D01、D05（装配与循环）；全程离线，不需要 key。

![D13 · 结构化状态四归属：存储域 / 附件 / 凭据 / 文件引用](diagrams/storage-surfaces.svg)

交互版：[storage-surfaces.html](diagrams/storage-surfaces.html) · IR 源：[storage-surfaces.architecture.json](diagrams/storage-surfaces.architecture.json)

## 0 知识点清单

本篇 十三 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 领域是 spec 对象不是名字：`defineDomain` 描述形状，`open(spec)` 按这个形状打开它 | 第 2 节 · `src/index.ts:101` |
| K2 | 校验在重开边界不在写入点：`put` 放行脏记录，`open()` 加载存量时才拒 | 第 2 节 · `src/index.ts:123` |
| K3 | `backup-and-skip` 是 per-record 布局专属，single 布局没有 backupRecord、回退到拒绝 | 第 2 节 · `src/index.ts:139` |
| K4 | 附件是内容寻址的不可变字节：id 由字节决定，同样的字节再存一次得到同一个 id | 第 3 节 · `src/index.ts:168` |
| K5 | 引用是不透明 id，不是路径也不是 bearer URL——字节留在后端 | 第 3 节 · `src/index.ts:176` |
| K6 | 凭据解析返回 `{value, source}`：来源分层可见，值本身永不落日志 | 第 4 节 · `src/index.ts:193` |
| K7 | 同名引用托管存储（文件）优先、缺失引用 fail closed | 第 4 节 · `src/index.ts:203` |
| K8 | watch 热轮换：外部改写 yaml 后，下一次 `resolve` 直接拿到新值，进程不重启 | 第 4 节 · `src/index.ts:214` |
| K9 | @ 提及背后是发现服务；配套提示段是条件渲染——read 在位才给指引 | 第 5 节 · `src/index.ts:238` |
| K10 | 跨会话引用按显式字节预算把快照渲染成 `additionalContext`，并按不可信内容对待 | 第 6 节 · `src/index.ts:282` |
| K11 | 候选受残留污染：启动必须清场，否则上一轮的会话会进候选列表 | 第 6 节 · `src/index.ts:50` |
| K12 | 自引用被明确拒绝：引用自己抛 `SESSION_REFERENCE_SELF_REFERENCE` | 第 6 节 · `src/index.ts:294` |
| K13 | 脚本化适配器是纯文本变体：每个 step 直接给最终回答，不调工具 | 第 6 节 · `src/plugins/scripted-adapter.ts:24` |

## 1 机制：四种归属，一条纪律

| 设施 | 状态归属 | 核心 API | 本示例验证什么 |
|:-----|:---------|:---------|:---------------|
| 存储域 | 插件自己的领域记录 | `defineDomain` + `storageDomain.open` | schema 校验发生在**重开边界**、backup-and-skip、真实落盘 |
| 附件 | 不可变字节 | `attachments.saveFile` / `fileHostPath` | sha256 id、字节逐字节读回、同字节去重 |
| 凭据 | 敏感值 | `credentials.resolve(credentialRef(...))` | `{value,source}` 分层、文件优先环境、**热轮换不重启** |
| 引用 | 指向别处的指针 | `fileReferences.list` / `sessionReferenceResolver` | @ 发现缝、条件提示段、跨会话快照进上下文、自引用拒绝 |

装配是「九行 agent 底座 + 十六行追加 = **25 行**」，全部写在 [cordis.patch.yml](cordis.patch.yml) 的 `insert:` 下（根 [cordis.yml](cordis.yml) 只有一行 `[]` 加一行注释）：底座九行与 [agent-loop 篇](../D05-dsh-agent-loop-demo/README.md) 相同，追加的十六行按用途分四组：

| 组 | 行 id | 说明 |
|---|---|---|
| 基础设施 | `fs-local`、`working-directory` | tool-fs / file-reference-local 的 inject 依赖 |
| S1 存储 | `storage`、`storage-json`、`storage-domain` | 路由 / 介质（`root: !!js dshHomePath('storages')`）/ 领域语义（`backend: json` 必填） |
| S2–S4 设施 | `attachment-local`、`credentials-local`、`file-reference-local`、`tool-fs` | 三个 local provider 各自 `extends` 服务基类并注册服务；`tool-fs` 只开 read/read_image |
| S5 读取面 | `session-log-deepseek`、`deepseek-llm-api-extensions`、`session-persistence-jsonl`、`session-query-sqlite`、`session-title`、`session-reference`、`scripted-adapter` | 会话读取面五行（同 [session 篇](../D06-dsh-session-demo/README.md) 配方）+ 引用服务 + 自写适配器 |

两个值得注意的装配决定：

- **local 一行即服务**：三个 local provider 都 `extends` 各自的服务基类并自己注册服务，patch 里**没有** `dsh-attachment` / `dsh-credentials` / `dsh-file-reference` 基类行——它们只作为类型与 `credentialRef` 等工具函数的来源存在于 package.json。
- **会话读取面复用 session 篇配方**：五行缺一不可；`session-query-sqlite` 用 `openAt: never` 不落索引文件，`node:sqlite` 根本不会被打开——这也是本示例在 Bun 下无需任何补丁的原因之一。

## 2 S1 存储域：schema 校验发生在重开边界

**考点** —— K1、K2、K3

**装配**——三行分工：路由、介质、领域语义。`backend: json` 必填：

```yaml
    # ── S1 存储域：路由（storage）+ 后端（json）+ 领域语义（domain）────────
    # backend 必填：没有 universally correct 的介质，部署必须显式选择。
    - id: storage
      name: '@deepseek-ai/dsh-storage'

    - id: storage-json
      name: '@deepseek-ai/dsh-storage-json'
      config:
        root: !!js dshHomePath('storages')

    - id: storage-domain
      name: '@deepseek-ai/dsh-storage-domain'
      config:
        backend: json
```

出处：`examples/D13-dsh-storage-demo/cordis.patch.yml:49-62`

**驱动**——`storageDomain.open(spec)` 收 **spec 对象**而不是名字（「领域长什么样」和「打开它」绑在一起）：

```ts
  // 两层分工：storage 只管路由，领域语义（schema/版本/表）在 storageDomain。
  // open 收 spec 对象而不是名字：把「领域长什么样」和「打开它」绑在一起。
  // [K1] 领域是 spec 对象不是名字：defineDomain 描述形状，open(spec) 按这个形状打开它。
  const spec = defineDomain({
    name: 'storage_demo_notes',
    version: 1,
    tables: {
      notes: domainTable(z.object({ id: z.string(), text: z.string() })),
    },
  })
  const domain = await ctx.storageDomain.open(spec)
  const notes = domain.table('notes')
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:99-110`（锚点 [K1] 在 :101）

接着 `put` 一份脏记录（`as never` 绕过类型），close 后重开：

```ts
  // rc.3 的真实边界：put 不做运行时 zod 校验（类型系统挡正常调用），
  // schema 校验发生在 open() 加载存量记录时——脏数据进得了介质，
  // 但进不了下一次打开的领域。
  // [K2] 校验在重开边界不在写入点：put 放行脏记录，open() 加载存量时才抛 invalid-record。
  await notes.put('n2', { id: 'n2' } as never)
  await domain.close()
  let rejected: DomainError | undefined
  try {
    await ctx.storageDomain.open(spec)
  } catch (error) {
    if (error instanceof DomainError) rejected = error
    else throw error
  }
  console.log(`脏记录重开：code=${rejected?.code}（table=${rejected?.detail?.table}, key=${rejected?.detail?.key}）`)
  assert(rejected?.code === 'invalid-record', '存量脏记录应当在 open 时被拒')
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:120-134`（锚点 [K2] 在 :123）

**实测**：

```text
=== S1 存储域：schema 校验 ===
put/get：STORAGE-DOMAIN-OK-21
   …（略）
backup-and-skip 重开：表内 1 条（坏记录已挪走），c1 仍在=true
落盘文件：.dsh-home/storages/storage_demo_notes.json
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 3–8 行）

**机制**——校验发生在 **`open()` 加载存量记录时**（`put` 放行脏记录的原因见 [K2] 注释）：`parseRecord` 失败抛 `DomainError`，`code='invalid-record'`，`detail` 带 `{table, key}` 精确定位——脏数据进得了介质，进不了下一次打开的领域。

对可丢弃的派生数据有第二条策略 `invalidRecords: 'backup-and-skip'`（坏记录挪走、记日志、照常打开；布局约束见 [K3] 注释）。示例用第二个领域 `storage_demo_cache` 演示这条策略，主领域保持 single：

```ts
  // 可丢弃的派生数据有另一条策略：backup-and-skip——把坏记录挪走、
  // 记日志、照常打开。它需要 per-record 布局（每条记录一份文档，
  // 才有东西可挪）；默认 single 布局没有 backupRecord，回退到拒绝。
  // [K3] backup-and-skip 是 per-record 布局专属：single 布局没有 backupRecord，回退到拒绝。
  const cacheSpec = defineDomain({
    name: 'storage_demo_cache',
    version: 1,
    layout: 'per-record',
    tables: {
      items: domainTable(z.object({ id: z.string(), text: z.string() })),
    },
  })
  const cache = await ctx.storageDomain.open(cacheSpec)
  await cache.table('items').put('c1', { id: 'c1', text: '派生数据' })
  await cache.table('items').put('bad', { id: 'bad' } as never)
  await cache.close()
  const tolerant = await ctx.storageDomain.open({ ...cacheSpec, invalidRecords: 'backup-and-skip' })
  const tolerantItems = tolerant.table('items')
  console.log(`backup-and-skip 重开：表内 ${tolerantItems.size} 条（坏记录已挪走），c1 仍在=${tolerantItems.get('c1') !== undefined}`)
  assert(tolerantItems.size === 1 && tolerantItems.get('c1') !== undefined, 'backup-and-skip 应当只跳过坏记录')
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:136-155`（锚点 [K3] 在 :139）

`KvTable` 提供 get/put/delete/update/entries/keys/size，`update` 是读-改-写一体；`Domain.close()` 后名字释放，可以立刻重开。

## 3 S2 附件：不可变字节与引用分离

**考点** —— K4、K5

**装配**——一行即服务（`LocalAttachmentStore extends AttachmentStore`）：

```yaml
    # ── S2 附件：LocalAttachmentStore  extends AttachmentStore，一行即服务 ───
    - id: attachment-local
      name: '@deepseek-ai/dsh-attachment-local'
```

出处：`examples/D13-dsh-storage-demo/cordis.patch.yml:64-66`

**驱动**——存字节、向本地后端要宿主路径读回、同字节再存一次：

```ts
  const bytes = new TextEncoder().encode('ATTACHMENT-BYTES-77')
  // [K4] 附件是内容寻址的不可变字节：id 由字节决定，同样的字节再存一次得到同一个 id。
  const ref = await ctx.attachments.saveFile({ data: bytes, name: 'note.txt' })
  console.log(`引用形状：attachmentId=${String(ref.attachmentId).slice(0, 16)}… name=${ref.name} bytes=${ref.bytes}`)
  assert(ref.bytes === bytes.length, '引用应当携带精确字节数')
  // 引用是不透明 id，不是路径也不是 bearer URL——日志里只有它。
  assert(!String(ref.attachmentId).includes('\\') && !String(ref.attachmentId).includes('http'), '引用不应是路径或 URL')

  // 字节由后端保管：宿主路径可读回，内容逐字节一致。
  // [K5] 引用是不透明 id，不是路径也不是 bearer URL——日志里只有它，字节留在后端。
  const hostPath = ctx.attachments.fileHostPath(ref)
  if (hostPath === undefined) throw new Error('断言失败：本地后端应当能给出宿主路径')
  const back = readFileSync(hostPath)
  console.log(`宿主路径读回：${back.length} 字节，内容一致=${Buffer.compare(back, Buffer.from(bytes)) === 0}`)
  assert(Buffer.compare(back, Buffer.from(bytes)) === 0, '附件字节应当逐字节一致')

  // 内容寻址：同样的字节再存一次，得到同一个 id（去重）。
  const again = await ctx.attachments.saveFile({ data: bytes, name: 'note.txt' })
  console.log(`同字节重存：id 相同=${String(again.attachmentId) === String(ref.attachmentId)}`)
  assert(String(again.attachmentId) === String(ref.attachmentId), '内容寻址应当去重')
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:167-186`（锚点 [K4] 在 :168）

**实测**：

```text
=== S2 附件：字节与引用分离 ===
引用形状：attachmentId=sha256:b5b153203… name=note.txt bytes=19
宿主路径读回：19 字节，内容一致=true
同字节重存：id 相同=true
```

**机制**——id 由字节决定，所以同样的字节再存一次得到**同一个 id**（去重），双运行时输出天然一致；字节落在 `DSH_HOME/attachments/v1`，`fileHostPath(ref)` 向本地后端要宿主路径读回。

## 4 S3 凭据：解析而不暴露

**考点** —— K6、K7、K8

**装配**——一行即服务（`LocalCredentialProvider extends CredentialProvider`；文档位置与 watch 见注释）：

```yaml
    # ── S3 凭据：LocalCredentialProvider extends CredentialProvider ─────────
    # 文档在 DSH_HOME/.credentials.yaml；watch 默认开，外部编辑热发布。
    - id: credentials-local
      name: '@deepseek-ai/dsh-credentials-local'
```

出处：`examples/D13-dsh-storage-demo/cordis.patch.yml:68-71`

**驱动**——`resolve(credentialRef(name))` 返回 **`{value, source} | undefined`**（rc.1 是裸字符串，rc.3 加了来源层）。四条规则各解析一次：

```ts
  // resolve 返回 {value, source}；纪律是只打印 source 与长度，值不落日志。
  // [K6] 凭据解析返回 {value, source}：来源分层可见，值本身永不落日志。
  const file = await ctx.credentials.resolve(credentialRef('DEMO_FILE_KEY'))
  console.log(`文件层：source=${file?.source}，值长度=${file?.value.length ?? 0}`)
  assert(file?.source === 'file' && file.value === 'file-secret-1', '文件层解析失败')

  const env = await ctx.credentials.resolve(credentialRef('DEMO_ENV_KEY'))
  console.log(`环境层：source=${env?.source}，值长度=${env?.value.length ?? 0}`)
  assert(env?.source === 'env' && env.value === 'env-secret-9', '环境层解析失败')

  // 同名引用：托管存储（文件）优先于环境——用户显式保存的不被环境顶掉。
  // [K7] 同名引用托管存储优先、缺失引用 fail closed：前者文件赢，后者返回 undefined。
  const shared = await ctx.credentials.resolve(credentialRef('DEMO_SHARED_KEY'))
  console.log(`文件与环境同名：source=${shared?.source}（托管存储优先）`)
  assert(shared?.source === 'file' && shared.value === 'from-file', '托管存储应当优先')

  // 不存在的引用：undefined（fail closed），不抛错也不猜值。
  const missing = await ctx.credentials.resolve(credentialRef('DEMO_SURELY_MISSING_KEY'))
  console.log(`不存在的引用：${missing === undefined ? 'undefined（fail closed）' : '(意外命中)'}`)
  assert(missing === undefined, '不存在的引用不应解析出值')
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:192-211`（锚点 [K6] 在 :193）

热轮换那一步是「外部改写 → watch 热发布 → 下一次 resolve 拿新值」，进程不重启：

```ts
  // 热轮换：外部改写文档，watch 热发布——下一次 resolve 拿到新值，无需重启。
  // [K8] watch 热轮换不重启：外部改写 yaml 后，下一次 resolve 直接拿到新值。
  rmSync(CREDS, { force: true })
  writeFileSync(CREDS, [
    'version: 1',
    'refs:',
    '  DEMO_FILE_KEY: file-secret-2',
    '  DEMO_SHARED_KEY: from-file',
    '',
  ].join('\n'), { encoding: 'utf8', mode: 0o600 })
  await waitFor(async () => (await ctx.credentials.resolve(credentialRef('DEMO_FILE_KEY')))?.value === 'file-secret-2',
    { intervalMs: 100, what: 'credentials watch 热发布 file-secret-2' })
  const rotated = await ctx.credentials.resolve(credentialRef('DEMO_FILE_KEY'))
  console.log(`热轮换：新值长度=${rotated?.value.length ?? 0}，source=${rotated?.source}（进程未重启）`)
  assert(rotated?.value === 'file-secret-2', 'watch 应当热发布新值')
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:213-227`（锚点 [K8] 在 :214）

**实测**：

```text
=== S3 凭据：解析而不暴露 ===
文件层：source=file，值长度=13
   …（略）
不存在的引用：undefined（fail closed）
热轮换：新值长度=13，source=file（进程未重启）
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 15–20 行）

**机制**——四条规则与两条平台陷阱：

- **分层**：`source='file'`（`DSH_HOME/.credentials.yaml`，必须 `version: 1` + `refs:` 嵌套，扁平布局被明确拒绝）与 `source='env'`（进程环境）；
- **托管存储优先**：同名引用文件层赢——用户显式保存的不被环境顶掉；
- **fail closed**：不存在的引用返回 `undefined`，不抛错也不猜值；
- **热轮换**：外部改写 yaml，watch（默认开，debounce 100ms）热发布，下一次 `resolve` 拿到新值，**进程不重启**。首读不靠 watch：凭据文档要在 boot 前就位，provider 启动时读取。
- **POSIX 权限**：credentials-local 要求文档**仅 owner 可读写**（mode 600），win32 直接 return 不检查。所以示例写凭据文档时先删旧文件、再按 `mode: 0o600` 创建——否则编辑器或上一轮留下的 644 文件会让 provider 在 init 阶段拒绝启动。

## 5 S4 文件引用：@ 提及的发现缝

**考点** —— K9

**装配**——发现服务一行，加上只开 read 的 `tool-fs`（提示段的条件渲染依赖它）：

```yaml
    # ── S4 文件引用：LocalFileReferenceService extends FileReferenceService ──
    - id: file-reference-local
      name: '@deepseek-ai/dsh-file-reference-local'

    # 只开 read/read_image：write/edit 关掉，本示例不改文件。
    - id: tool-fs
      name: '@deepseek-ai/dsh-tool-fs'
      config:
        write: false
        edit: false
```

出处：`examples/D13-dsh-storage-demo/cordis.patch.yml:73-82`

**驱动**——列候选，再问系统提示里有没有文件引用指引：

```ts
  const agent = fileRefHandle.agent
  // [K9] @ 提及背后是发现服务；配套提示段是条件渲染——read 工具在位才给模型 @ 语法指引。
  const candidates = await ctx.fileReferences.list(agent, 'src/in', new AbortController().signal)
  console.log(`@src/in 候选：${candidates.map(c => `${c.path}(${c.kind})`).join(', ')}`)
  assert(candidates.some(c => c.kind === 'file' && c.path.endsWith('index.ts')), '应当发现 src/index.ts')

  // 提示段是条件渲染：read 工具在位才给模型 @ 语法的指引。
  const assembly = await ctx.systemPrompt.assemble({ scope: agent })
  const section = assembly.sections.find(s => s.name === 'context:file-reference')
  const hasGuidance = section !== undefined && section.text.includes('@')
  console.log(`系统提示含文件引用指引：${hasGuidance}（read 工具在位）`)
  assert(hasGuidance, 'read 在位时应当渲染文件引用指引')
}
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:237-249`（锚点 [K9] 在 :238）

**实测**：

```text
=== S4 文件引用 ===
@src/in 候选：src/index.ts(file), src/plugins(directory)
系统提示含文件引用指引：true（read 工具在位）
```

**机制**——`fileReferences.list(agent, query, signal)` 返回 `{path, kind: 'file'|'directory'}[]`；配套提示段是**条件渲染**（见 [K9]）——能力与指引同进同出，模型不会拿到一个用不了的语法。

## 6 S5 跨会话引用：快照按预算进上下文

**考点** —— K10、K11、K12、K13

**装配**——会话读取面五行 + 引用服务（显式字节预算见注释）：

```yaml
    # ── S5 跨会话引用：会话读取面五行（同 dsh-session-demo 配方）───────────
    - id: session-log-deepseek
      name: '@deepseek-ai/dsh-session-log-deepseek'

    # session-log-deepseek 注入 deepseekLlmApiExtensions；缺这一行它永远 pending。
    - id: deepseek-llm-api-extensions
      name: '@deepseek-ai/dsh-deepseek-llm-api-extensions'

    - id: session-persistence-jsonl
      name: '@deepseek-ai/dsh-session-persistence-jsonl'
      config:
        root: !!js dshHomePath('sessions')
        compression: none

    # openAt: never = 不落 SQLite 索引文件；精确读/列表/可见历史照常可用。
    - id: session-query-sqlite
      name: '@deepseek-ai/dsh-session-query-sqlite'
      config:
        path: ':memory:'
        openAt: never

    - id: session-title
      name: '@deepseek-ai/dsh-session-title'
      config:
        fallbackMaxWords: 5
        fallbackMaxBytes: 40
        maxTitleBytes: 80

    # 引用服务：显式字节预算，不依赖模型路由的 context window 估算。
    - id: session-reference
      name: '@deepseek-ai/dsh-session-reference'
      config:
        maxReferenceBytes: 65536
```

出处：`examples/D13-dsh-storage-demo/cordis.patch.yml:84-116`

**驱动**——先用脚本化适配器给源会话播种一条真实 turn（人类消息带 `STORAGE-REF-MARKER-13`），`whenIdle` + `sessions.flush` 落盘；另一条会话做引用方：列候选、prepare、再试一次自引用。第一步是清场——候选数与落盘清单必须从干净状态开始：

```ts
// 清掉上一次运行的会话与存储残留：S5 的候选数、S1 的落盘清单必须从干净状态开始。
// [K11] 候选受残留污染：不清场，上一轮的会话会进候选列表、S1 的落盘清单会多出旧文件。
rmSync(join(HOME, 'sessions'), { recursive: true, force: true })
rmSync(join(HOME, 'storages'), { recursive: true, force: true })
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:49-52`（锚点 [K11] 在 :50）

清完场，引用方列候选、prepare、再试一次自引用：

```ts
  const candidates = await ctx.sessionReferenceResolver.listCandidates(viewer)
  const found = candidates.find(c => String(c.sessionId) === String(sourceId))
  console.log(`候选 ${candidates.length} 条，含源会话：${found !== undefined}（label=${found?.label}）`)
  assert(found !== undefined, '源会话应当出现在引用候选里')

  // prepare：源会话快照渲染成 additionalContext（不可信内容），标记在其中。
  // [K10] 跨会话引用按显式字节预算把快照渲染成 additionalContext，并按不可信内容对待。
  const prepared = await ctx.sessionReferenceResolver.prepare(
    viewer,
    [{ type: 'text', text: '结合之前那条会话回答。' }],
    [{ sessionId: sourceId }],
    { provider: 'lab-scripted', model: 'seed' },
  )
  const contextText = JSON.stringify(prepared.additionalContext ?? null)
  console.log(`快照进上下文：${prepared.additionalContext !== undefined}，含标记：${contextText.includes('STORAGE-REF-MARKER-13')}`)
  assert(prepared.additionalContext !== undefined && contextText.includes('STORAGE-REF-MARKER-13'), '引用快照应当携带源会话内容')
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:276-291`（锚点 [K10] 在 :282）

自引用被明确拒绝：

```ts
  // 自引用被明确拒绝：引用别的会话才有意义。
  // [K12] 自引用被明确拒绝：引用自己抛 SESSION_REFERENCE_SELF_REFERENCE。
  let selfCode: string | undefined
  try {
    await ctx.sessionReferenceResolver.prepare(
      viewer, [{ type: 'text', text: '引用自己' }], [{ sessionId: viewer.id }],
      { provider: 'lab-scripted', model: 'seed' },
    )
  } catch (error) {
    selfCode = (error as { code?: string }).code
  }
  console.log(`自引用：code=${selfCode}`)
  assert(selfCode === 'SESSION_REFERENCE_SELF_REFERENCE', '自引用应当被拒')
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:293-305`（锚点 [K12] 在 :294）

而这份「源会话」是脚本化适配器播的种——纯文本变体，见 [K13]：

```ts
  // [K13] 纯文本变体：每个 step 直接给最终回答、不调工具——存储示例只需要会话日志里
  // 有一条真实的人类消息与助手回答，供跨会话引用读取。
  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
```

出处：`examples/D13-dsh-storage-demo/src/plugins/scripted-adapter.ts:24-26`（锚点 [K13] 在 :24）

**实测**：

```text
=== S5 跨会话引用 ===
候选 2 条，含源会话：true（label=请记住标记 STORAGE-REF-MARKER-13，）
快照进上下文：true，含标记：true
自引用：code=SESSION_REFERENCE_SELF_REFERENCE
```

**机制**——三个点：

- **候选受残留污染**：启动清场见 [K11]；`listCandidates(viewer)` 排除自己、按 cwd 亲和排序。
- **快照按预算**：`prepare(viewer, content, [{sessionId}], route)` 把源会话渲染成 `additionalContext`（一条 UserMessage，按**不可信内容**对待）。
- **自引用被拒**：引用自己抛 `code='SESSION_REFERENCE_SELF_REFERENCE'`——引用别的会话才有意义。

## 7 运行

```bash
cd examples/D13-dsh-storage-demo
pnpm install             # 39 依赖精确 pin（含 session-reference 的三个硬依赖）
#
pnpm start               # Node：五场景全离线，末行 STORAGE_DEMO_OK
pnpm run start:bun       # Bun：不挂 ptc/subprocess，无需任何补丁，正文逐行一致
#
pnpm run typecheck       # tsc --noEmit：类型契约校验（无输出即通过）
```

入口是官方 `boot()`：读 `cordis.yml`（`[]`）与 patch 清单建起整棵服务树，脚本化适配器随装配就位：

```ts
const ctx = await boot(
  'dsh-storage-demo', CONFIG,
  loadOverlayPatches('dsh-storage-demo', PATCH),
  undefined, BASE_URL,
)
```

出处：`examples/D13-dsh-storage-demo/src/index.ts:74-78`

`pnpm` 的 allowBuilds 放行了 koffi 的安装脚本，但本示例不触发它的加载路径（SQLite `openAt: never`）。

口径说明：S1 的「落盘文件」一行是 `path.relative` 的结果，分隔符随平台（POSIX `/`、win32 `\`），此处按实跑平台记录；`attachmentId` 只打印前 16 字符。原始留档在 [runtime-out-node.txt](runtime-out-node.txt) 与 [runtime-out-bun.txt](runtime-out-bun.txt)（与本机实跑只差 runtime 版本行与路径分隔符）。 （全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）

## 8 文件与验证

```text
D13-dsh-storage-demo/
├── package.json              # 39 依赖，全部精确 pin
├── pnpm-workspace.yaml       # pnpm 11 设置：allowBuilds / minimumReleaseAge，不声明 packages
├── tsconfig.json             # 只做类型检查，不产出 JS；与 agent-loop 篇逐字相同
├── .gitignore                # node_modules/ + .dsh-home/
├── cordis.yml                # []：装配全部来自 patch 清单
├── cordis.patch.yml          # 装配清单（第 1 节的四组表；场景节逐段展示）
├── runtime-out-node.txt      # Node 实测输出留档
├── runtime-out-bun.txt       # Bun 实测输出留档
└── src/
    ├── index.ts              # 312 行：五场景，装配与 fixture 全在开头
    └── plugins/
        └── scripted-adapter.ts  # 42 行：离线文本路由
```

`package.json` 的 39 个依赖全部精确 pin（无 `^`）。其中 `dsh-compaction`、`dsh-output-retention`、`dsh-typert-protocol` 不是 patch 行而是 `session-reference` 的硬依赖——缺了 import 即失败。

`scripted-adapter.ts` 与 agent-loop / session 篇的同名插件同一契约，但这里是**纯文本变体**（见 [K13]）。文件末尾的 `name` / `inject` / `apply` 是 cordis 插件形态；`registerAdapter` 内部走 `ctx.effect`，fiber 销毁时路由自动回收。

`src/index.ts` 开头是 fixture：设置 `DSH_HOME`、清理残留、在 boot 前写好 `version: 1` 的凭据文档（`mode: 0o600`）、设置 `DEMO_*` 环境变量。之后每个场景一个块，第 2～6 节就是这些块。示例的 `assert()` 不做 TS 类型收窄，narrowing 用 `if (!x) throw`。

### 按顺序验证

`pnpm install` → `pnpm run typecheck`（无输出、退出码 0）→ `pnpm start`（末行 `STORAGE_DEMO_OK`，与第 2～6 节实测一致）→ `pnpm run start:bun`（正文逐行相同，仅首行 runtime 标识不同）。跑完 `.dsh-home/` 里留下 `storages/`、`attachments/`、`sessions/` 与 `.credentials.yaml`（已 gitignore，下次启动自动清理）。

示例不依赖任何环境变量、端口或外部服务：S3 用到的 `DEMO_*` 环境变量由 `index.ts` 自己在进程内设置，凭据文档也在 boot 前自动写好。Node ≥22.18（本文用 26.13.1 验证）/ Bun ≥1.4.5；cordis fork 的 `.ts` 由 tsx 加载，`start:bun` 走 Bun 原生转译，没有构建步骤。本目录就是完整工程，拷到任何位置都能独立安装运行。

## 9 延伸阅读

四类设施的实现细节：`ctx.storage` 的路由与后端注册见 [storage 包](../../sources/deepseek-harness/packages/storage/storage/src/index.ts)；附件的本地后端、凭据的 watch 热发布、文件引用的发现缝，分别在 `sources/deepseek-harness/packages/attachment`、`packages/credentials`、`packages/file-reference` 下；会话持久化见 [session 包](../../sources/deepseek-harness/packages/session)；Harness home 的位置规则见 [home-paths](../../sources/deepseek-harness/packages/util/home-paths/src/index.ts)。

## 10 本篇不覆盖

- **会话格式迁移链（v0→v4）与 telemetry 后端**：[D06 篇](../D06-dsh-session-demo/README.md)。
- **`session-query-sqlite` 的检索面**：本篇只演四类存储的归属；SQL 检索读 `packages/session-query/**`。
- **`workspace` 与 deliverables 的归属**：[D11 篇](../D11-dsh-jobs-demo/README.md)。
- **凭据的 UI 表单与脱敏**：[D19 篇](../D19-dsh-settings-demo/README.md)（`role('secret')` 的 wire 脱敏）。

## 11 小结

这个示例验证了五件事：

- 存储域的 schema 校验边界在**重开**而不是写入：脏数据进得了介质，进不了下一次打开的领域；backup-and-skip 是 per-record 布局专属的第二条策略；
- 附件是不可变字节：日志里只有 `sha256:…` id，字节在后端，同字节去重；
- 凭据的边界在**解析**：`{value, source}` 分层、文件优先环境、watch 热轮换不重启，值永不落日志；
- 文件引用是条件渲染的发现缝：read 工具在位才渲染 @ 指引，能力与指引同进同出；
- 跨会话引用按显式字节预算把别的会话快照放进上下文（不可信内容），自引用被明确拒绝。

兄弟示例：[dsh-session-demo](../D06-dsh-session-demo/README.md)（会话日志与读取面配方）、[dsh-jobs-demo](../D11-dsh-jobs-demo/README.md)（turn 外机制，同样消费 storage）、[dsh-skills-mcp-demo](../D12-dsh-skills-mcp-demo/README.md)（外部能力，凭据缝的另一侧消费者）。
上一篇：[D12 · dsh 的外部能力接入示例](../D12-dsh-skills-mcp-demo/README.md) ｜ 下一篇：[D14 · dsh 的 guardrail 示例](../D14-dsh-guardrail-demo/README.md)
