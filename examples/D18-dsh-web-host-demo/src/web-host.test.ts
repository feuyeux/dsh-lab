/**
 * web-host.test.ts —— 宿主座位的回归测试：三个 named-route 座位、SSE 事件流、
 * fallback、upgrade，以及 dispose 之后端口真的释放。
 *
 * 这些断言都能反向变红：把 `match()` 的最长前缀改成「先注册者胜」、
 * 把 fallback 换成 200、把 SSE 的 `res.on('close')` 退订删掉，对应的用例立刻失败。
 *
 * @module dsh-web-host-demo/web-host.test
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { connect } from 'node:net'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { registerDemoRoutes, ROUTE_SEATS } from './routes.ts'
import { SessionEventSource, type SessionEvent } from './session-events.ts'

interface Host {
  readonly ctx: Context
  readonly origin: string
  readonly port: number
  readonly events: SessionEventSource
  dispose(): Promise<void>
}

/** 只装 webserver（不经 boot）：测试要快、要能单独跑。 */
async function startHost(): Promise<Host> {
  const ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const events = new SessionEventSource({ intervalMs: 2 })
  ctx.effect(() => () => { events.dispose() }, 'test: session events')
  ctx.effect(() => registerDemoRoutes(ctx.webServer, events), 'test: demo routes')
  const port = ctx.webServer.port
  assert.ok(port !== undefined, 'webServer bound no port')
  return {
    ctx,
    origin: ctx.webServer.getOrigin(),
    port,
    events,
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

/** 读一条 JSON 响应。 */
async function getJson(origin: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${origin}${path}`)
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

test('exact 座位压过全部 prefix，且 fallback 不参与竞争', async () => {
  const host = await startHost()
  try {
    const { status, body } = await getJson(host.origin, ROUTE_SEATS.exact)
    assert.equal(status, 200)
    assert.equal(body.seat, 'exact')
    assert.equal(body.path, ROUTE_SEATS.exact)
  } finally {
    await host.dispose()
  }
})

test('prefix 座位：短前缀接住 /demo/*，长前缀接住 /demo/long/*（最长者胜）', async () => {
  const host = await startHost()
  try {
    const short = await getJson(host.origin, '/demo/anything')
    assert.equal(short.body.seat, 'prefix')

    const long = await getJson(host.origin, '/demo/long/deep/path')
    assert.equal(long.body.seat, 'long-prefix')
    assert.equal(long.body.path, '/demo/long/deep/path')

    // 前缀边界：`/demolition` 不是 `/demo` 的子树，必须落到 fallback。
    const boundary = await getJson(host.origin, '/demolition')
    assert.equal(boundary.status, 404)
    assert.equal(boundary.body.seat, 'fallback')
  } finally {
    await host.dispose()
  }
})

test('fallback 座位：无人认领的 pathname 拿到 fallback 的 404，而不是空响应', async () => {
  const host = await startHost()
  try {
    const { status, body } = await getJson(host.origin, '/nope/at/all?q=1')
    assert.equal(status, 404)
    assert.equal(body.seat, 'fallback')
    assert.equal(body.path, '/nope/at/all')
    assert.equal(body.target, '/nope/at/all?q=1')
  } finally {
    await host.dispose()
  }
})

test('SSE 座位：读到 ≥2 条事件后 abort，订阅被回收', async () => {
  const host = await startHost()
  try {
    const abort = new AbortController()
    const response = await fetch(`${host.origin}${ROUTE_SEATS.eventsPrefix}/live`, { signal: abort.signal })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)

    const reader = response.body?.getReader()
    assert.ok(reader !== undefined, 'SSE response has no body')
    const decoder = new TextDecoder()
    const events: SessionEvent[] = []
    let buffer = ''
    while (events.length < 2) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false, 'SSE stream ended before two events')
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
    abort.abort()
    await reader.cancel().catch(() => undefined)

    assert.equal(events.length, 2)
    assert.deepEqual(events.map(event => event.seq), [1, 2])
    assert.deepEqual(events.map(event => event.type), ['session/created', 'assistant/delta'])

    // abort 之后 handler 的 close 回调要退订，否则事件源会一直占着定时器。
    for (let tick = 0; tick < 100 && host.events.subscriberCount > 0; tick += 1) {
      await new Promise<void>((resolveDone) => { setTimeout(resolveDone, 5) })
    }
    assert.equal(host.events.subscriberCount, 0, 'SSE subscriber leaked after client abort')
  } finally {
    await host.dispose()
  }
})

test('upgrade 座位：按 pathname 精确匹配，handler 自己写 101 与协议负载', async () => {
  const host = await startHost()
  try {
    const text = await new Promise<string>((resolveDone, reject) => {
      const socket = connect(host.port, '127.0.0.1')
      const chunks: string[] = []
      socket.once('error', reject)
      socket.on('connect', () => {
        socket.write([
          `GET ${ROUTE_SEATS.upgrade} HTTP/1.1`,
          `Host: 127.0.0.1:${String(host.port)}`,
          'Connection: Upgrade',
          'Upgrade: d18-demo',
          '',
          '',
        ].join('\r\n'))
      })
      socket.on('data', (chunk) => { chunks.push(String(chunk)) })
      socket.on('close', () => { resolveDone(chunks.join('')) })
    })
    assert.match(text.split('\r\n')[0] ?? '', /^HTTP\/1\.1 101 /)
    assert.match(text, /seat=upgrade path=\/demo\/upgrade/)
  } finally {
    await host.dispose()
  }
})

test('dispose 后端口释放：能重新 bind 同一端口', async () => {
  const host = await startHost()
  const port = host.port
  await host.dispose()

  const probe = createServer()
  try {
    await new Promise<void>((resolveDone, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => { resolveDone() })
    })
    const address = probe.address()
    assert.ok(address !== null && typeof address === 'object' && address.port === port)
  } finally {
    await new Promise<void>((resolveDone) => { probe.close(() => { resolveDone() }) })
  }
})
