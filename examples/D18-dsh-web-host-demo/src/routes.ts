/**
 * 三个座位一次摆齐：named route（exact / prefix）+ fallback + upgrade。
 *
 * 匹配顺序由上游固定：先 exact 全表，再最长 prefix，最后 fallback
 * （`packages/host/webserver/src/index.ts` 的 `match()` / `responderFor()`）。
 *
 * 出题意图：把「浏览器能看到的那一面」拆成四个座位，每个座位各讲一条规则——
 *   谁先谁后（exact → 最长 prefix → fallback）、前缀怎么判边界、fallback 为什么只有一个、
 *   upgrade 为什么是另一张表。学完之后应当能自己回答：一条 pathname 会被谁接走。
 * 知识点锚点：[K1] 路由匹配只有一条规则：exact → 最长 prefix → fallback ｜
 *   [K2] prefix 按路径段判边界，最长者胜出、与注册顺序无关 ｜ [K3] fallback 只有一个座位 ｜
 *   [K4] upgrade 是另一张表，只认精确 pathname ｜ [K5] SSE 必须挂在 handler 上
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { SessionEventSource } from './session-events.ts'

/** 本示例注册的路由清单，测试与 README 共用同一份口径。 */
export const ROUTE_SEATS = {
  /** exact：整条 pathname 逐字匹配。 */
  exact: '/demo/hello',
  /** prefix：`/demo` 及其子树。 */
  prefix: '/demo',
  /** prefix：比 `/demo` 更长，`/demo/long/*` 归它。 */
  longPrefix: '/demo/long',
  /** prefix：同样比 `/demo` 更长，`/demo/events/*` 归它（SSE）。 */
  eventsPrefix: '/demo/events',
  /** upgrade：只按 pathname 精确匹配。 */
  upgrade: '/demo/upgrade',
} as const

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** 请求目标（含 query）与 pathname 两个口径都给，方便对照匹配规则。 */
function targetOf(req: IncomingMessage): { target: string; pathname: string } {
  const target = req.url ?? '/'
  return { target, pathname: new URL(target, 'http://placeholder').pathname }
}

/**
 * 注册本示例的全部座位。
 * @param server - 宿主 webserver 服务（`ctx.webServer`）。
 * @param events - 会话事件源，SSE 座位从它读事件。
 * @returns 一次性回收全部注册的 disposer（逆序）。
 */
export function registerDemoRoutes(server: WebServer, events: SessionEventSource): () => void {
  const disposers: (() => void)[] = []

  // 座位 1a：exact。命中即用，不再看 prefix / fallback。
  // [K1] 路由匹配只有一条规则：exact 全表优先 → 最长 prefix → fallback。
  // exact 逐字相等，所以 /demo/hello 虽落在 /demo 前缀里，仍走 exact 这张表。
  disposers.push(server.register({
    kind: 'exact',
    path: ROUTE_SEATS.exact,
    auth: 'anonymous',
    handler: (req, res) => {
      json(res, 200, {
        seat: 'exact',
        match: ROUTE_SEATS.exact,
        path: targetOf(req).pathname,
        message: 'hello from a named exact route',
      })
    },
  }))

  // 座位 1b：短 prefix。`/demo/*` 的兜底前哨，会被更长的 prefix 抢走。
  disposers.push(server.register({
    kind: 'prefix',
    path: ROUTE_SEATS.prefix,
    auth: 'anonymous',
    handler: (req, res) => {
      const { target, pathname } = targetOf(req)
      json(res, 200, {
        seat: 'prefix',
        match: ROUTE_SEATS.prefix,
        path: pathname,
        target,
        note: '长 prefix 存在时，/demo/events/* 不会落到这里',
      })
    },
  }))

  // 座位 1c：长 prefix（JSON）。用来证明「最长前缀胜出」而不是「短的先注册就先赢」。
  // [K2] prefix 按路径段判边界、最长者胜出：startsWith(`${prefix}/`) 要求路径段对齐
  // （/demolition 不算 /demo 的子树），命中时取 prefix.length 最大的那条，与注册顺序无关。
  disposers.push(server.register({
    kind: 'prefix',
    path: ROUTE_SEATS.longPrefix,
    auth: 'anonymous',
    handler: (req, res) => {
      const { target, pathname } = targetOf(req)
      json(res, 200, {
        seat: 'long-prefix',
        match: ROUTE_SEATS.longPrefix,
        path: pathname,
        target,
        note: '命中的是最长前缀，不是先注册的 /demo',
      })
    },
  }))

  // 座位 1d：长 prefix + SSE。handler 自己持有 response：写出头之后一直不 end。
  // [K5] SSE 必须挂在 handler 上：resource 形态由 webserver 写回且只许 GET/HEAD，
  // 事件流只能用 handler —— 只有 handler 持有 response 的生命周期，回收点是 res.on('close')。
  disposers.push(server.register({
    kind: 'prefix',
    path: ROUTE_SEATS.eventsPrefix,
    auth: 'anonymous',
    handler: (req, res) => {
      const { target } = targetOf(req)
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
    },
  }))

  // 座位 2：fallback —— 唯一一个「没被任何 named route 认领」的应答者。
  // [K3] fallback 只有一个座位：registerFallback() 只接受一次注册，第二次抛错；
  // 没人注册时未命中的请求一律 404——「谁占这个座位」是装配级契约。
  disposers.push(server.registerFallback({
    auth: 'anonymous',
    handler: (req, res) => {
      const { target, pathname } = targetOf(req)
      json(res, 404, {
        seat: 'fallback',
        path: pathname,
        target,
        note: '没有 named route 认领这个 pathname，落到唯一的 fallback 座位',
      })
    },
  }))

  // 座位 3：upgrade —— 只按 pathname 精确匹配；自己负责协议协商与 socket 使用。
  // [K4] upgrade 是另一张表：registerUpgrade() 写的是 server.on('upgrade') 的分发表，
  // 只认精确 pathname、没有前缀概念；没匹配上的直接 socket.destroy()。
  disposers.push(server.registerUpgrade({
    path: ROUTE_SEATS.upgrade,
    auth: 'anonymous',
    handler: (req, socket: Duplex) => {
      const { target } = targetOf(req)
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: d18-demo',
        'Connection: Upgrade',
        '',
        '',
      ].join('\r\n'))
      socket.write(`seat=upgrade path=${target}\r\n`)
      socket.end()
    },
  }))

  return () => {
    for (const dispose of [...disposers].reverse()) dispose()
  }
}
