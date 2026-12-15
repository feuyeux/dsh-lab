/**
 * dsh-web-host-demo —— 宿主与网关面的五个场景：
 *   S1 三个 named-route 座位：exact / 短 prefix / 长 prefix（最长前缀胜出）
 *   S2 SSE：会话事件流挂在长 prefix 上，读到 2 条后客户端 abort
 *   S3 fallback：没有 named route 认领的 pathname 落到唯一 fallback
 *   S4 upgrade：独立座位，只按 pathname 精确匹配，自己写协议
 *   S5 typert：描述符 → Gateway 派发 → Client `$mount()` → `ctx.remote.*` 调方法
 *   S6 收尾：dispose 后端口释放（能重新 bind 同一端口）
 *
 * 全离线：不碰模型、不需要 key、只绑 127.0.0.1、端口由 OS 分配。
 * Node 与 Bun 双运行时：输出除首行 runtime 标识外逐行一致。
 *
 * 出题意图：把「宿主 + 网关」这两半各自拆成可单独断言的场景——HTTP 侧的四个座位与
 *   事件流、RPC 侧的描述符 → 派发 → 挂载 → 调用。学完之后应当能自己回答：
 *   一条 HTTP 请求或一次远程调用，分别会被哪一层接走。
 * 知识点锚点：[K6] host 必须是具体 IP 字面量，port: 0 由 OS 分配 ｜
 *   [K7] dispose 后端口真的释放（能重新 bind 同一端口） ｜
 *   [K8] typert 是四包分工：描述符 / 注册表 / Gateway 派发 / Client 挂载 ｜
 *   [K11] 失败码由 Gateway 自己给，Client 只负责把请求发出去
 */
import { connect } from 'node:net'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { createInProcessOwnerPeer } from './remote/carrier.ts'
import { mountRemoteClient } from './remote/client.ts'
import { registerDemoRoutes, ROUTE_SEATS } from './routes.ts'
import { SessionEventSource, type SessionEvent } from './session-events.ts'

/** 有界轮询：等谓词成立再继续，超时抛错——替代定长 sleep 的状态探针。 */
async function waitFor(predicate: () => boolean, { timeoutMs = 5000, intervalMs = 5, what = '' } = {}) {
  const t0 = Date.now()
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${what}`)
    await new Promise<void>((resolveTick) => { setTimeout(resolveTick, intervalMs) })
  }
}


const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

/** 从一条 SSE 流里读满 `count` 条 `data:` 事件后由调用方 abort。 */
async function readSse(origin: string, path: string, count: number): Promise<{ events: SessionEvent[]; aborted: boolean }> {
  const abort = new AbortController()
  const response = await fetch(`${origin}${path}`, { signal: abort.signal })
  if (response.headers.get('content-type')?.startsWith('text/event-stream') !== true) {
    throw new Error(`expected text/event-stream, got ${String(response.headers.get('content-type'))}`)
  }
  const reader = response.body?.getReader()
  if (reader === undefined) throw new Error('SSE response has no body')
  const decoder = new TextDecoder()
  const events: SessionEvent[] = []
  let buffer = ''
  try {
    while (events.length < count) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      let cut = buffer.indexOf('\n\n')
      while (cut !== -1) {
        const block = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        const data = block.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
        if (data.length > 0) events.push(JSON.parse(data) as SessionEvent)
        cut = buffer.indexOf('\n\n')
      }
    }
  } finally {
    abort.abort()
    await reader.cancel().catch(() => undefined)
  }
  return { events, aborted: abort.signal.aborted }
}

/** 向 upgrade 座位发一条原始请求，读到 `HTTP/1.1 101` 与首行负载。 */
async function readUpgrade(port: number, path: string): Promise<string> {
  const socket = connect(port, '127.0.0.1')
  const chunks: string[] = []
  await new Promise<void>((resolveDone, reject) => {
    socket.once('error', reject)
    socket.on('connect', () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${String(port)}`,
        'Connection: Upgrade',
        'Upgrade: d18-demo',
        '',
        '',
      ].join('\r\n'))
    })
    socket.on('data', (chunk) => { chunks.push(String(chunk)) })
    socket.on('close', () => { resolveDone() })
  })
  return chunks.join('')
}

/** 读一条 HTTP 响应并解析 JSON。 */
async function getJson(origin: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${origin}${path}`)
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

/** 端口是否已释放：能重新 bind 就说明 listener 真的关了。 */
// [K7] dispose 后端口真的释放：判据不是「看着像关了」，而是探针能重新 listen 同一端口
// （上游 dispose 还要显式销毁已升级的 socket 与握手未完成的 TLS 连接）。
async function portIsFree(port: number): Promise<boolean> {
  const probe = createServer()
  try {
    await new Promise<void>((resolveDone, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => { resolveDone() })
    })
    return true
  } catch {
    return false
  } finally {
    await new Promise<void>((resolveDone) => { probe.close(() => { resolveDone() }) })
  }
}

/** 打印一条路由证据（不含端口，保证 Node/Bun 输出逐行一致）。 */
function printRoute(label: string, path: string, status: number, seat: unknown): void {
  console.log(`[route] ${label.padEnd(14)} ${path.padEnd(18)} status=${String(status)} seat=${String(seat)}`)
}

// ── 宿主装配：五行，全部来自 cordis.patch.yml ───────────────────────────────
const ctx: Context = await boot(
  'dsh-web-host-demo',
  CONFIG,
  loadOverlayPatches('dsh-web-host-demo', PATCH),
  undefined,
  BASE_URL,
)
const entryCount = [...ctx.loader.entries()].length
console.log(`[host] boot ok: loader entries=${String(entryCount)}`)

const origin = ctx.webServer.getOrigin()
const port = ctx.webServer.port as number
// [K6] host 必须是具体 IP 字面量：通配地址（0.0.0.0 / ::）在配置校验期就被拒
// （绑定所有网卡会把 RCE 暴露给网络）。port: 0 = OS 分配，端口事后用 ctx.webServer.port 读。
console.log(`[host] webServer bind=127.0.0.1 port=OS-assigned protocol=${ctx.webServer.protocol}`)

const events = new SessionEventSource({ sessionId: 'd18-session', intervalMs: 5 })
ctx.effect(() => () => { events.dispose() }, 'd18: session event source')
ctx.effect(() => registerDemoRoutes(ctx.webServer, events), 'd18: demo routes')

// ── S1：exact / 短 prefix / 长 prefix ─────────────────────────────────────────
console.log('\n=== S1 named route：exact 先于 prefix，长 prefix 先于短 prefix ===')
const hello = await getJson(origin, ROUTE_SEATS.exact)
printRoute('S1 exact', ROUTE_SEATS.exact, hello.status, hello.body.seat)
const short = await getJson(origin, '/demo/anything')
printRoute('S1 short-prefix', '/demo/anything', short.status, short.body.seat)
const long = await getJson(origin, '/demo/long/probe')
printRoute('S1 long-prefix', '/demo/long/probe', long.status, long.body.seat)

// ── S2：SSE 事件流 ──────────────────────────────────────────────────────────
console.log('\n=== S2 SSE：/demo/events/* 的长 prefix 座位，读 2 条后 abort ===')
const stream = await readSse(origin, '/demo/events/live', 2)
for (const event of stream.events) {
  console.log(`[sse] id=${String(event.seq)} event=${event.type} text=${event.text}`)
}
console.log(`[sse] events=${String(stream.events.length)} aborted=${String(stream.aborted)}`)
// abort 之后订阅者要退订；轮询到退订完成，比定长 sleep 稳（超时即抛错）。
await waitFor(() => events.subscriberCount === 0, { what: 'SSE 订阅者退订' })
console.log(`[sse] subscribers=${String(events.subscriberCount)}`)

// ── S3：fallback ────────────────────────────────────────────────────────────
console.log('\n=== S3 fallback：没有 named route 认领 → 唯一 fallback 座位 ===')
const fallback = await getJson(origin, '/nope/at/all')
printRoute('S3 fallback', '/nope/at/all', fallback.status, fallback.body.seat)

// ── S4：upgrade ─────────────────────────────────────────────────────────────
console.log('\n=== S4 upgrade：只按 pathname 精确匹配，协议由 handler 自己写 ===')
const upgrade = await readUpgrade(port, ROUTE_SEATS.upgrade)
const statusLine = upgrade.split('\r\n')[0] ?? '(no status line)'
const payloadLine = upgrade.split('\r\n').find(line => line.startsWith('seat=')) ?? '(no payload)'
console.log(`[upgrade] ${statusLine}`)
console.log(`[upgrade] ${payloadLine}`)

// ── S5：typert 两侧 ─────────────────────────────────────────────────────────
console.log('\n=== S5 typert：Host 描述符 → Gateway 派发 → Client $mount() → ctx.remote ===')
// 描述符不是在本文件登记的：`typert-loader` 行扫到两个包各自的 exports["./typert"]
// 并注册进来——api-remote-access 的是**生成物**，echo-remote 的是手写制品。
// [K8] typert 是四包分工：描述符是数据、注册表是表、Gateway 是派发、Client 是挂载后的门面。
// 这一行看到的是「注册表」这一环：ctx.typert.local 由 typert-loader 填入。
const registered = ctx.typert.local.list().map(descriptor => descriptor.id).sort()
const generated = registered.filter(id => id.startsWith('@deepseek-ai/'))
const handwritten = registered.filter(id => id.startsWith('@d18/'))
console.log(`[typert] ctx.typert.local 由 typert-loader 填入：total=${String(registered.length)}`)
console.log(`[typert]   generated(@deepseek-ai/*)=${generated.join(',')}`)
console.log(`[typert]   handwritten(@d18/*)=${handwritten.join(',')}`)
console.log(`[typert] hasSeen(echoRemote/echo)=${String(ctx.typert.local.hasSeen('echoRemote/echo'))}`)

const owner = createInProcessOwnerPeer(ctx)
const direct = await ctx.typertGateway.invoke({
  namespace: 'echoRemote',
  method: 'echo',
  args: { message: 'direct gateway.invoke' },
  peer: owner.peer,
})
console.log(`[typert] direct invoke -> ${JSON.stringify(direct)}`)

const client = await mountRemoteClient(ctx)
const first = await client.ctx.remote.echoRemote.echo('hello via $mount')
const second = await client.ctx.remote.echoRemote.echo('second call')
console.log(`[typert] client call#1 -> ok=${String(first.ok)} ${JSON.stringify(first.ok ? first.value : first.error)}`)
console.log(`[typert] client call#2 -> ok=${String(second.ok)} ${JSON.stringify(second.ok ? second.value : second.error)}`)
// 少一个必填 wire 字段：Client 照样发出去，失败由 Host 的 Gateway 判定。
// [K11] 失败码由 Gateway 自己给：类型不过 codec → gateway/input-invalid；字段不在 wire 名单
// → gateway/arguments-invalid；端点不存在 → gateway/invocation-unavailable。Client 只负责发。
const rejected = await client.ctx.remote.echoRemote.echo(undefined as unknown as string)
console.log(`[typert] client missing-field -> ok=${String(rejected.ok)} code=${rejected.ok ? '-' : rejected.error.code}`)
await client.unmount()
console.log(`[typert] after $mount dispose: namespace=${String((client.ctx.remote as unknown as Record<string, unknown>).echoRemote === undefined ? 'gone' : 'still-mounted')}`)
await client.ctx.fiber.dispose()

// ── S6：dispose + 端口释放 ───────────────────────────────────────────────────
console.log('\n=== S6 dispose：逆序回收后端口应释放 ===')
await ctx.fiber.dispose()
console.log(`[dispose] port ${String(port)} free=${String(await portIsFree(port))}`)

console.log('\nWEB_HOST_DEMO_OK')
