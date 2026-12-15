# D18 · 宿主与网关面：webserver 的四个座位 + typert 的两侧

本示例把「浏览器能看到的那一面」拆成两半：**HTTP 座位**（`@deepseek-ai/dsh-host-webserver` 的 exact / prefix / fallback / upgrade + 一条 SSE 会话事件流）与 **RPC 座位**（`typert` 描述符 → `@deepseek-ai/dsh-api-gateway` 派发 → Client `ctx.remote.$mount()` 调到自定义服务）。全部离线：不碰模型、不需要 key、只绑 `127.0.0.1:0`。

> **先跑起来**
>
> ```bash
> cd examples/D18-dsh-web-host-demo
> pnpm install
> pnpm start          # 打印 HTTP 五场景 + typert 两侧 + 跑 13 条断言
> ```
>
> **学完你能** —— 在 host-webserver 上挂自己的路由座位，并用 api-gateway 暴露一个 RPC。
> **前置** —— D01（boot 装配）；全程离线，不需要 key。

![D18 · 浏览器能看到的那一面：四个 HTTP 座位 + typert 两侧](diagrams/host-gateway.svg)

交互版：[host-gateway.html](diagrams/host-gateway.html) · IR 源：[host-gateway.architecture.json](diagrams/host-gateway.architecture.json)

dsh 的 Web GUI 就是这两半拼起来的：`frontend-static` 占住唯一的 fallback 座位发 SPA，`dsh-client-connection` 占住 `/api` 与 `/api/remote.mux`，各业务包把自己的 Remote 方法注册进 Gateway。本示例去掉模型与会话内核，只留「宿主 + 网关」的骨架。

版本面：`@deepseek-ai/* 0.3.0-rc.2`、`@deepseek-ai/cordis 4.2.0`；实测 Node `v26.13.1` 与 Bun `1.4.5`。

> 一句话前置：typert 链路里 `ctx.typert` → loader 校验 → Gateway 派发 → 进程内 carrier → `$mount()` → `ctx.remote.*` **全部是真链路**；只有 `@d18/echo-remote` 的两份 `lib/typert.*.js` 制品是手写的（形状与上游生成物同款），原因与复现见第 8 节。同一次运行里 `typert-loader` 注册的 `@deepseek-ai/dsh-api-remote-access#remoteAccess/follow` 是**上游真生成物**，两者并排出现，分界看得见。

## 0 知识点清单

本篇 十二 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 路由匹配只有一条规则：exact → 最长 prefix → fallback | 第 2 节 · `src/routes.ts:58` |
| K2 | prefix 按路径段判边界，最长者胜出、与注册顺序无关 | 第 2 节 · `src/routes.ts:92` |
| K3 | fallback 只有一个座位，只能注册一次 | 第 4 节 · `src/routes.ts:141` |
| K4 | upgrade 是另一张表，只认精确 pathname | 第 5 节 · `src/routes.ts:157` |
| K5 | SSE 必须挂在 handler 上：回收点是 `res.on('close')` 与订阅归零 | 第 3 节 · `src/routes.ts:111` · `src/session-events.ts:81` |
| K6 | host 必须是具体 IP 字面量，`port: 0` 由 OS 分配 | 第 7 节 · `src/index.ts:150` |
| K7 | dispose 后端口真的释放：能重新 bind 同一端口才算 | 第 7 节 · `src/index.ts:115` |
| K8 | typert 是四包分工：描述符 / 注册表 / Gateway 派发 / Client 挂载 | 第 6 节 · `src/index.ts:195` |
| K9 | Client 是独立的 Cordis 树，`$mount()` 之前 `ctx.remote.*` 不存在 | 第 6 节 · `src/remote/client.ts:51` |
| K10 | 进程内 carrier：`ClientConnectionRpc.call` → `host.typertGateway.invoke` | 第 6 节 · `src/remote/carrier.ts:71` |
| K11 | 失败码由 Gateway 自己给，Client 只负责把请求发出去 | 第 6 节 · `src/index.ts:220` |
| K12 | 手写制品过的是同一套校验，只是「类型 → 描述符」这一步由人补 | 第 8 节 · `src/remote/host-contribution.ts:26` · `src/remote/contract.ts:17` |

## 1 机制：四个座位，一条匹配规则

**考点** —— K1、K2、K3、K4

`WebServer` 持有三张 named route 表（exact / prefix / upgrade）加**一个** fallback 槽。HTTP 请求进来只走一个函数（`sources/deepseek-harness/packages/host/webserver/src/index.ts:650`、`match()` 在 `:655-666`）：

```ts
  private match(pathname: string): WebRoute | WebResourceRoute | undefined {
    const exact = this.exact.get(pathname)
    if (exact !== undefined) return exact
    let best: WebRoute | WebResourceRoute | undefined
    for (const [prefix, route] of this.prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      if (best === undefined || prefix.length > best.path.length) best = route
    }
    return best
  }
```

出处：`sources/deepseek-harness/packages/host/webserver/src/index.ts:797-806`

`responderFor()` 就是 `this.match(pathname) ?? this.fallback`。四个座位各自怎么进这张表：

| 座位 | 注册接口 | 匹配规则 | 本示例的 pathname |
|---|---|---|---|
| exact | `register({ kind: 'exact' })` | pathname 逐字相等 | `/demo/hello` |
| prefix | `register({ kind: 'prefix' })` | 最长者胜，按**路径段**边界 | `/demo`、`/demo/long`、`/demo/events` |
| fallback | `registerFallback()` | 唯一槽，兜底 404 | 所有未命中 |
| upgrade | `registerUpgrade()` | 另一张表，只认精确 pathname | `/demo/upgrade` |

**认证默认是 required**：`WebRoute.auth` 省略时按 `'required'` 处理，没有 Peer 的请求会得到 401/403/503。本示例的四个座位都显式写 `auth: 'anonymous'`——离线演示没有登录态，这是最小可跑配置；生产里应当按需收紧或接 `websocket/authorize` 决策。

由此有三条推论：**exact 全表优先**（`/demo/hello` 虽落在 `/demo` 前缀里，仍走 exact）；**最长 prefix 胜出、与注册顺序无关**（`/demo/long/probe` 命中 `/demo/long`）；**前缀按路径段判**（`/demolition` 不满足 `startsWith('/demo/')`——这条由源码得出，未跑用例）。

`host` 是 fail-loud 的一部分：它必须是**具体 IP 字面量**，通配地址（`0.0.0.0` / `::`）在配置校验期就被拒（`index.ts:359-366`，注释写明「绑定所有网卡会把 RCE 暴露给网络」）。本示例 `host: 127.0.0.1`、`port: 0`（OS 分配），端口事后用 `ctx.webServer.port` 读。

## 2 场景①：named route 的三种命中（S1）

**考点** —— K1、K2

**装配**——三个座位的 pathname 集中在一处（`src/routes.ts`）：

```ts
export const ROUTE_SEATS = {
  /** exact：整条 pathname 逐字匹配。 */
  exact: '/demo/hello',
  /** prefix：`/demo` 及其子树。 */
  prefix: '/demo',
  /** prefix：比 `/demo` 更长，`/demo/long/*` 归它。 */
  longPrefix: '/demo/long',
```

出处：`examples/D18-dsh-web-host-demo/src/routes.ts:20-26`（锚点 [K1] 在 :58）

**驱动**——三条请求各打一次（`src/index.ts`）：

```ts
const hello = await getJson(origin, ROUTE_SEATS.exact)
printRoute('S1 exact', ROUTE_SEATS.exact, hello.status, hello.body.seat)
const short = await getJson(origin, '/demo/anything')
printRoute('S1 short-prefix', '/demo/anything', short.status, short.body.seat)
const long = await getJson(origin, '/demo/long/probe')
printRoute('S1 long-prefix', '/demo/long/probe', long.status, long.body.seat)
```

出处：`examples/D18-dsh-web-host-demo/src/index.ts:160-165`

**实测**：

```text
=== S1 named route：exact 先于 prefix，长 prefix 先于短 prefix ===
[route] S1 exact       /demo/hello        status=200 seat=exact
[route] S1 short-prefix /demo/anything     status=200 seat=prefix
[route] S1 long-prefix /demo/long/probe   status=200 seat=long-prefix
```

**机制**——三条命中都由第 1 节那句 `match()` 决定。守它的是 `web-host.test.ts` 的两个用例；把 `ROUTE_SEATS.longPrefix` 改成 `/demo`，第二个立刻变红。

## 3 场景②：SSE 必须是 handler（S2）

**考点** —— K5

named route 有两种写法：`handler(req, res)`（路由自己持有 response，方法任意）与 `resource(request) => Response`（webserver 写回，只 `GET`/`HEAD`，其余 405）。事件流只能用前者：写出 `text/event-stream` 头之后**不 end**，每条事件一次 `res.write`。

**装配**——长 prefix 座位 + 自己的回收点（`src/routes.ts`）：

```ts
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        // 上游 gzip 中间件对 SSE 一律不压缩；这里显式声明一次，读起来更直白。
        'x-d18-seat': 'sse-prefix',
      })
      res.flushHeaders()
      res.write(`: d18 session stream for ${target}\n\n`)
      const unsubscribe = events.subscribe((event) => {
        res.write(`id: ${String(event.seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      })
      // 客户端 abort / 连接关闭 → 退订；处理函数不 try/finally 也能回收，
      // 因为 response 的 close 是这条流的唯一终结点。
      res.on('close', () => {
        unsubscribe()
        res.end()
      })
```

出处：`examples/D18-dsh-web-host-demo/src/routes.ts:119-136`（锚点 [K5] 在 :111）

上游对 SSE 有专门照顾：gzip 中间件的 filter 明确跳过 `text/event-stream`（`index.ts:246-249`），不必担心压缩把帧打碎。

**驱动**——`fetch` + `reader.read()` 读满 2 条就 abort；下面是拆帧的核心循环（`src/index.ts` 的 `readSse()`，`finally` 里 `abort()` 后 `reader.cancel()`）：

```ts
      let cut = buffer.indexOf('\n\n')
      while (cut !== -1) {
        const block = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        const data = block.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
        if (data.length > 0) events.push(JSON.parse(data) as SessionEvent)
        cut = buffer.indexOf('\n\n')
      }
```

出处：`examples/D18-dsh-web-host-demo/src/index.ts:70-77`

**实测**：

```text
=== S2 SSE：/demo/events/* 的长 prefix 座位，读 2 条后 abort ===
[sse] id=1 event=session/created text=会话已创建（脚本第 1 条）
[sse] id=2 event=assistant/delta text=第一段流式增量（脚本第 2 条）
[sse] events=2 aborted=true
[sse] subscribers=0
```

**机制**——`subscribers=0` 是真回收的证据：`abort()` → 连接关闭 → `res.on('close')` 退订 → 计数归零。事件源是**自造**的（`src/session-events.ts`）：4 条脚本事件、5ms 间隔、有人订阅才起表；只借了真会话的 `seq / sessionId / type` 形状。守它的是 `web-host.test.ts` 的「SSE 座位」用例——abort 后还要轮询等订阅归零（最多 100×5ms），「看着像回收」过不了关。

## 4 场景③：fallback 只有一个座位（S3）

**考点** —— K3

**装配**——`registerFallback()` 只接受一次注册，第二次抛错；没人注册时未命中的请求一律 404（`index.ts:477-483`、`:534-538`）：

```ts
  disposers.push(server.registerFallback({
    auth: 'anonymous',
    handler: (req, res) => {
      const { target, pathname } = targetOf(req)
      json(res, 404, {
        seat: 'fallback',
```

出处：`examples/D18-dsh-web-host-demo/src/routes.ts:143-148`（锚点 [K3] 在 :141）

**驱动**——打一条没人认领的 pathname：

```ts
const fallback = await getJson(origin, '/nope/at/all')
printRoute('S3 fallback', '/nope/at/all', fallback.status, fallback.body.seat)
```

出处：`examples/D18-dsh-web-host-demo/src/index.ts:180-181`

**实测**：

```text
=== S3 fallback：没有 named route 认领 → 唯一 fallback 座位 ===
[route] S3 fallback    /nope/at/all       status=404 seat=fallback
```

**机制**——这正是 Web 发行版里 `frontend-static` 的位置（`frontend-static/src/index.ts:152`）。两个细节：`path` 与 `target` 分开给——匹配只看 `pathname`，query 只在 `target` 里；重复注册 fallback 会抛 `webserver: fallback already registered`，所以「谁占这个座位」是装配级契约。

## 5 场景④：upgrade 是另一张表（S4）

**考点** —— K4

**装配**——`registerUpgrade()` 写的是 `server.on('upgrade')` 的分发表（`index.ts:584-617`）：**只按 pathname 精确匹配**，没有前缀概念；没匹配上的直接 `socket.destroy()`（`:603-606`）。协议协商与 socket 之后的读写全归 handler：

```ts
  disposers.push(server.registerUpgrade({
    path: ROUTE_SEATS.upgrade,
    auth: 'anonymous',
    handler: (req, socket: Duplex) => {
      const { target } = targetOf(req)
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: d18-demo',
        'Connection: Upgrade',
```

出处：`examples/D18-dsh-web-host-demo/src/routes.ts:159-167`（锚点 [K4] 在 :157）

**驱动**——用 `node:net` 裸连，不走 `fetch`（`src/index.ts` 的 `readUpgrade()`）：

```ts
    socket.on('data', (chunk) => { chunks.push(String(chunk)) })
    socket.on('close', () => { resolveDone() })
  })
  return chunks.join('')
```

出处：`examples/D18-dsh-web-host-demo/src/index.ts:102-105`

**实测**：

```text
=== S4 upgrade：只按 pathname 精确匹配，协议由 handler 自己写 ===
[upgrade] HTTP/1.1 101 Switching Protocols
[upgrade] seat=upgrade path=/demo/upgrade
```

**机制**——`101` 与负载都不是框架给的：webserver 只把匹配到的 socket 交给 handler。一个真实细节：`api-gateway` 激活时看到 `webServer` 会自己认领 `/api/remote.mux` 这个 upgrade 座位（`api/gateway/src/index.ts:258` 起）——本示例的 upgrade 表里其实有**两个**座位，我们只断言自己那个。

## 6 场景⑤：typert 的两侧（S5）

**考点** —— K8、K9、K10、K11

typert 不是一个包，是四个包的分工：

```text
描述符（数据）                运行时（注册表 + 派发）              客户端（挂载 + 调用）
protocol.@Remote  ─┐
                   ├─ createTypertRemoteInfo ─→ registry.ctx.typert ─→ gateway.ctx.typertGateway ─→ connection carrier ─→ gateway/client.ctx.remote.$mount()
loader ./typert ───┘                                (local 表)            (invoke/stream)            (rpc.call/open)         (命名空间子服务)
```

**装配**——两行 yml：`typert-loader` 把 `exports["./typert"]` 的制品搬进注册表，`echo-remote` 是本示例的自定义服务：

```yaml
    - id: typert-loader
      name: '@deepseek-ai/dsh-typert-loader'
      config:
        packages:
          - '@deepseek-ai/dsh-api-remote-access'
```

出处：`examples/D18-dsh-web-host-demo/cordis.patch.yml:47-51`

**驱动**——三件事：读注册表、直接 `invoke`、再起 Client 树调 `$mount` 后的命名空间（`src/index.ts`）：

```ts
const registered = ctx.typert.local.list().map(descriptor => descriptor.id).sort()
const generated = registered.filter(id => id.startsWith('@deepseek-ai/'))
const handwritten = registered.filter(id => id.startsWith('@d18/'))
console.log(`[typert] ctx.typert.local 由 typert-loader 填入：total=${String(registered.length)}`)
```

出处：`examples/D18-dsh-web-host-demo/src/index.ts:197-200`（锚点 [K8] 在 :195）

**实测**：

```text
=== S5 typert：Host 描述符 → Gateway 派发 → Client $mount() → ctx.remote ===
[typert] ctx.typert.local 由 typert-loader 填入：total=2
   …（略）
[typert] client missing-field -> ok=false code=gateway/arguments-invalid
[typert] after $mount dispose: namespace=gone
```
（摘自 [runtime/out-node.txt](runtime/out-node.txt) 第 23–32 行）

**机制**——四段各自有出处：

- **登记**：`typert-loader` 扫 Loader 行 → 读 `package.json` 的 `exports["./typert"]` → 动态 import → `validateTypertManifest()` → `ctx.typert.register(manifest)`（`typert/loader/src/index.ts:40` / `:362` / `:448`）。同一段代码路径，两个来源并排：`generated` 那行是上游真生成物，`handwritten` 那行是本示例手写制品。
- **派发**：`ctx.typertGateway.invoke()`（`api/gateway/src/index.ts:401`）按 `ns/method` 在 `ctx.typert.local` 取描述符 → 校验 args 的字段名与 codec → `ctx.get(descriptor.service)` 取活服务 → `Reflect.apply`；依赖是 `static inject = ['typert', 'remoteAccess']`（`:221`），只有非 owner principal 才走 `remoteAccess.decide()`。
- **客户端 + 载体**：Client 是一棵**独立** Cordis 树，三样缺一不可（`src/remote/client.ts`）：`installConnection`(carrier) + `typert-registry/client` + `api-gateway/client`，然后 `ctx.remote.$mount()`；`$mount`（`api/gateway/src/client/index.ts:214`）按 namespace 建追踪子服务，卸载时整组消失。`transport.rpc` 是 carrier 契约（`client/connection/src/client/index.ts:90`）——给了它，Connection 就不再走 fetch、也不开 WebSocket；本示例的 carrier 只有二十来行（`src/remote/carrier.ts`）：拆 `ns/method` → `host.typertGateway.invoke({...})`。

`calls` 从 2 起是因为前面已 direct invoke 过一次——同一个服务实例，两条入口共享计数，顺带证明「Client 调到的就是宿主那个 Service 对象」。失败码是 Gateway 自己给的：类型不过 codec → `gateway/input-invalid`；字段不在 wire 名单 → `gateway/arguments-invalid`；端点不存在 → `gateway/invocation-unavailable`；摘掉 strict 描述符之后**不允许回退 SRC 派发**（`typert.local.hasSeen()` 的作用）。守它的是 `remote.test.ts` 的七个用例。

## 7 场景⑥：dispose 后端口真的释放（S6）

**考点** —— K6、K7

**装配**——无新增行；回收语义在上游 `dispose`（`index.ts:632-642`）：`close()` + `closeAllConnections()` + 显式销毁 `upgradedSockets` 与 `tlsConnections`（Node 的 `closeAllConnections()` 既不含已升级的 socket，也不含握手未完成的 TLS 连接）。

**驱动**——`dispose()` 之后用 `node:net` 重新 bind 同一端口（`src/index.ts` 的 `portIsFree()`）：

```ts
async function portIsFree(port: number): Promise<boolean> {
  const probe = createServer()
  try {
    await new Promise<void>((resolveDone, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => { resolveDone() })
    })
    return true
```

出处：`examples/D18-dsh-web-host-demo/src/index.ts:117-124`（锚点 [K7] 在 :115）

**实测**（端口号每次不同，这里是某次实测值）：

```text
=== S6 dispose：逆序回收后端口应释放 ===
[dispose] port 60139 free=true
```

**机制**——`free=true` 不是「看着像关了」：探针能重新 listen 才为真（`web-host.test.ts` 的同名用例）。

## 8 探针：生成与手写的分界在哪

**考点** —— K12

验收要求「生成的客户端能调到自定义服务」，而本仓只能做到「描述符手写、其余全真」。分界如下：

| 环节 | 谁做的 | 证据 |
|---|---|---|
| TS 类型 → 描述符（`TYPERT` / `TYPERT_REMOTE`） | **手写**（`packages/echo-remote/lib/typert.*.js`） | 文件头注释 + 下面的探针 |
| Client 侧类型（`TypertRemoteMap` 声明合并） | **手写**（`src/remote/contract.ts`） | 文件头注释 |
| 制品校验 + 注册（`./typert` → `ctx.typert`） | 真：`typert-loader` | `[typert] total=2` 两行 |
| 上游某个包的描述符 | 真：`dsh-api-remote-access` 的生成物 | `generated(@deepseek-ai/*)=…remoteAccess/follow` |
| 派发 / 校验 / 失败码 | 真：`dsh-api-gateway` | 三条失败码断言 |
| 载体 / 挂载 / 调用 | 真：`client-connection` + `api-gateway/client` | `$mount` + `calls` 自增 |

**为什么关不上**——生成器认 `@Remote` 时要求声明它的文件属于**已注册的 workspace 包**且包名是 `@deepseek-ai/dsh-typert-protocol`（`analyzer.ts:2084` 的 `isTypeMetaSymbol()`），而 `registrationForFile()` 只把 `<root>/packages/**` 算作注册包（`:543`、`:2770`）。本仓是**独立安装域**，protocol 躺在 `node_modules` 里 → 符号识别不到 → `invocations` 为空 → 导出校验报错。

**实测**（`pnpm run probe:typert` 的连续 7 行；完整输出另有 workspace 根、`workspace.ts → validateExport()` 与结论行，末尾以 `TYPERT_PROBE_BLOCKED_AT_GENERATION` 收尾——探针刻意不失败，真正的门禁是 `typecheck` 与两套 `test`）：

```text
[probe] discovered @d18/echo-remote faces=host root=packages/echo-remote
[probe] face=host package=@d18/echo-remote
[probe]   services=[echoRemote]
[probe]   invocations=[]
[probe] manifest exports 声明了 ./typert=true ./remote=true
[probe] generation blocked: typert(host): @d18/echo-remote publishes Remote artifacts but has no Remote methods
[probe] 上游位置：packages/typert/generator/src/analyzer.ts → isTypeMetaSymbol()
```

`services=[echoRemote]` 与 `invocations=[]` 的对照是关键：`@typert service` 是 **JSDoc 标签**（纯文本，分析器读到就认），`@Remote` 需要符号身份（读不到）。失败点因此非常具体，不是「生成器跑不起来」。

**手写制品不是假数据**：它们过 `typert-loader` 的 `validateTypertManifest()`（`remote.test.ts` 直接调它断言）；结构与生成物逐字对齐（`{package, face, schemas, model, invocations}`，`invocations` 由 `createTypertRemoteInfo()` 产出）；失败码、codec 校验、`hasSeen` 语义全走 Gateway 真实代码。

要让生成链在本仓合上只有两条路，都不属于「一个示例该做的事」：把 protocol 源码 vendored 进 `<root>/packages/`（等于复制上游 1800 行），或把示例改成 monorepo 内的 workspace 包（破坏「一文一工程、独立安装域」的约定）。所以选手写制品，并把边界写在这里。

## 9 运行

```bash
cd examples/D18-dsh-web-host-demo
pnpm install                 # 独立安装域；@d18/echo-remote 用 link: 直接链到 packages/
pnpm start                   # Node：node --import tsx/esm src/index.ts
pnpm run start:bun           # Bun：bun src/index.ts
pnpm run typecheck           # tsc -p tsconfig.json（含 packages/echo-remote/src 与 scripts/）
pnpm test                    # node --test：13 个用例（6 + 7）
pnpm run test:bun            # bun test：同一批 13 个用例
pnpm run probe:typert        # 生成链路探针（预期在生成处停住，见第 8 节）
```

`pnpm start` 的输出结构 = 下面三行装配头 + 第 2～7 节的六段实测 + 末行 `WEB_HOST_DEMO_OK`：

```text
runtime = node v26.13.1
[host] boot ok: loader entries=7
[host] webServer bind=127.0.0.1 port=OS-assigned protocol=http:
```

Node 与 Bun 的正文逐行一致，只差首行 `runtime = …` 与 S6 那行 OS 分配的端口号。


（全量输出落盘：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)）
## 10 文件与验证

```text
D18-dsh-web-host-demo/
├── cordis.yml                 # 根清单：刻意留空 []
├── cordis.patch.yml           # 宿主清单：六行
├── tsconfig.json              # 示例 typecheck（含 src + scripts + packages/echo-remote/src）
├── tsconfig.host.json         # 仅供生成器找 workspace 根（探针用）
├── packages/echo-remote/      # 自定义服务包：Cordis Service + 一个 @Remote 方法
│   ├── src/index.ts           #   服务实现
│   └── lib/typert.*.js(.d.ts) #   ★ 手写制品：Host 面 TYPERT / Client 面 TYPERT_REMOTE
├── scripts/probe-typert.ts    # 生成链路探针：跑到失败处打印上游位置
└── src/
    ├── index.ts               # 六个场景 S1–S6（= pnpm start）
    ├── routes.ts              # 座位注册
    ├── session-events.ts      # 自造会话事件源（不接 agent-loop）
    ├── remote/carrier.ts      # 进程内 carrier：ClientConnectionRpc → ctx.typertGateway
    ├── remote/client.ts       # Client 树：installConnection + $mount
    ├── remote/{contract,host-contribution}.ts # 手写客户端类型 / 两个制品接到两个入口
    ├── web-host.test.ts       # 6 个用例
    └── remote.test.ts         # 7 个用例
```

## 11 源码地图与延伸阅读

正文里的 `文件:行号` 都指本仓只读快照 `sources/deepseek-harness/`。六个入口的上游位置如下（具体行号见正文各节）：

| 关注点 | 上游位置 |
|---|---|
| 路由表、fallback、upgrade、dispose | `packages/host/webserver/src/index.ts` |
| Gateway 宿主 / 客户端 | `packages/api/gateway/src/index.ts`、`.../src/client/index.ts` |
| 描述符工厂 / 注册表 | `packages/typert/protocol/src/remote-info.ts`、`packages/typert/registry/src/service.ts` |
| Loader 自动登记 | `packages/typert/loader/src/index.ts` |
| 生成器（只用于探针） | `packages/typert/generator/src/{analyzer,workspace}.ts` |
| 连接载体契约 / 本示例不覆盖的座位 | `packages/client/connection/src/client/index.ts`、`frontend-static/src/index.ts`、`directory-picker/src/index.ts` |

## 12 本篇不覆盖

- **真实浏览器 SPA**：fallback 座位在发行版里属于 `frontend-static`，它还会调 `renderIndex()` 把 `webserver/index-inject` 的行注入 index.html。本示例只用 fallback 演示「404 谁答」，不发 HTML、不做 asset 缓存头、不跑 Vite 构建。本仓没有 Web 客户端示例（终端面见 [D15 篇](../D15-dsh-chat-demo/README.md)），客户端插件体系的入口在仓库根 [`README.md`](../../README.md)。
- **TLS**：`tls: {certFile, keyFile}` 会把同一个 listener 换成 `node:https`（`index.ts:562-583`）。证书生命周期、mTLS、HSTS、HTTP→HTTPS 重定向上游都不做，本示例也不做。
- **`directory-picker` 原生实现**：`DirectoryPicker` 是抽象 Service，native 实现要 Electron/系统对话框，browse 实现要客户端 UI。本示例一个窗口都没有，只引用座位关系，不装配。
- **真实 `dsh-client-connection` Host 半边**：它需要 `webServer` + `credentials`（cookie 签名私钥落在 `$DSH_HOME/.credentials.yaml`）+ 浏览器 token 换取。本示例的 Client 走进程内 carrier，`/api` 与 `/api/remote.mux` 上的鉴权一条都没演。
- **Gateway 的流与转发事件**：`stream()` / `$events` / `$on` / `RemoteJournalStream` / WebSocket mux 心跳与压缩全部没断言。carrier 的 `open()` 已接到 `gateway.stream()`，但没有用例驱动它。
- **非 owner principal 的访问控制**：`remoteAccess.decide()` 只在非 owner 时生效，本示例手造的 Peer 是 owner，所以策略、`snapshotFor`、`remoteAccess/follow` 的语义都没碰。
- **真实 session 事件形状**：`src/session-events.ts` 只借了 `seq / sessionId / type` 三个字段，不是 `dsh-session` 的 `SessionEventMap`；要看真会话日志去 [D06 篇](../D06-dsh-session-demo/README.md)。
- **`typert` 生成段**：见第 8 节，本仓关不上（需要 protocol 成为本工作区的注册包）。因此本篇从不说「typert 已覆盖」，只说「两侧运行时覆盖了，制品是手写的」。

## 13 小结

webserver 的语义只有一个函数 `match()`：exact → 最长 prefix → fallback；upgrade 是另一张只认精确 pathname 的表，四个座位各司其职、冲突在注册期就抛。SSE 必须挂在 handler 上，因为只有 handler 持有 response 的生命周期，回收点是 `res.on('close')`，abort 之后订阅要归零。typert 是四包分工：描述符是数据、注册表是表、Gateway 是派发、Client 是挂载后的门面——`ctx.remote.*` 在 `$mount()` 之前根本不存在。真链路能跑到 `$mount()`，唯一断点是「类型 → 描述符」的生成段；断点位置、原因与复现都在第 8 节，手写制品过的是同一套校验。
上一篇：[D17 · scope 的两级隔离：注册视图与事件路由](../D17-dsh-scope-demo/README.md) ｜ 下一篇：[D19 · 配置命名空间：settings 表单、schema 校验与 volatile 热重载](../D19-dsh-settings-demo/README.md)
