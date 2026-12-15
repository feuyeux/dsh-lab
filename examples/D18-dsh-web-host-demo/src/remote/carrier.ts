/**
 * 进程内 carrier：把 `dsh-client-connection` 的 RPC 面直接接到宿主侧
 * `ctx.typertGateway` 上，不经过 HTTP、不经过 WebSocket。
 *
 * 这正是 gateway README 说的那条路：「an in-process Connection carrier
 * provides equivalent streams directly without opening it」——
 * `ClientConnectionRpc.call/open` 是 carrier 契约，浏览器实现走 fetch/WS，
 * 而这里由同进程的 Host 直接实现。
 *
 * 出题意图：把「Client 到 Host 之间那段路」显式化——carrier 是唯一需要替换的一层，
 *   给了它，Connection 就不再走 fetch、也不开 WebSocket。
 * 知识点锚点：[K10] 进程内 carrier：ClientConnectionRpc.call → host.typertGateway.invoke
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { PeerId, PeerScope } from '@deepseek-ai/dsh-typert-protocol'

/**
 * 造一个「本进程 owner Peer」。
 *
 * 真实装配里 Peer 由 `dsh-client-connection` 的 Host 半边在受理请求时创建
 * （`ctx.connection.createPeer()`）；进程内 carrier 没有受理环节，所以这里按
 * `PeerScope` 的字段手造一个 owner Peer：principal 是 owner，因此 Gateway
 * 不做 `remoteAccess.decide()`（那条路只对非 owner 生效）。
 * @param host - 宿主 Context，Peer 的 `ctx` 与生命期都挂在它下面。
 * @returns owner Peer 与它的 dispose。
 */
export function createInProcessOwnerPeer(host: Context): { peer: PeerScope; dispose: () => Promise<void> } {
  const abort = new AbortController()
  const owned = host.effect(() => () => { abort.abort() }, 'd18: in-process owner peer')
  const peer: PeerScope = {
    id: 'd18-in-process-owner' as PeerId,
    ctx: host,
    principal: { kind: 'owner' },
    signal: abort.signal,
    interactions: 'none',
    dispose: async () => { await owned() },
  }
  return { peer, dispose: async () => { await peer.dispose() } }
}

/** 把 `<namespace>/<method>` 拆成 Gateway 请求的两个字段。 */
function splitEndpoint(endpoint: string): { namespace: string; method: string } {
  const at = endpoint.indexOf('/')
  if (at <= 0 || at === endpoint.length - 1) {
    throw new Error(`d18 carrier: endpoint ${JSON.stringify(endpoint)} is not <namespace>/<method>`)
  }
  return { namespace: endpoint.slice(0, at), method: endpoint.slice(at + 1) }
}

/** 取出 Client 侧发来的具名参数对象（Gateway 的 wire 口径是 `{ args: {...} }`）。 */
function argsOf(payload: unknown): Readonly<Record<string, unknown>> {
  const args = (payload as { readonly args?: unknown } | null)?.args
  if (typeof args !== 'object' || args === null) {
    throw new Error('d18 carrier: payload must be { args: {...} }')
  }
  return args as Readonly<Record<string, unknown>>
}

/**
 * 创建进程内 carrier。
 * @param host - 已挂 `typertGateway` 的宿主 Context。
 * @returns `ClientConnectionRpc` 面：`call` 走 unary，`open` 走逻辑流。
 */
export function createInProcessCarrier(host: Context): ClientConnectionRpc {
  const { peer } = createInProcessOwnerPeer(host)
  return {
    async call(channel, endpoint, payload, signal) {
      if (channel !== '/api') throw new Error(`d18 carrier: only the /api channel exists, got ${JSON.stringify(channel)}`)
      // [K10] carrier 是 carrier 契约的实现：拆 ns/method → host.typertGateway.invoke，
      // 业务/Gateway 的 RemoteError 原样折进 error 分支，其余异常继续抛给 $mount 折叠。
      const { namespace, method } = splitEndpoint(endpoint)
      try {
        const value = await host.typertGateway.invoke({
          namespace,
          method,
          args: argsOf(payload),
          peer,
          ...(signal === undefined ? {} : { signal }),
        })
        return { ok: true, value }
      } catch (error) {
        // 业务/Gateway 的 RemoteError 原样折进 error 分支（Connection 的线上口径），
        // 其余异常继续抛给 `$mount` 的 carrierFailure 折叠。
        const failure = remoteErrorOf(error)
        if (failure === undefined) throw error
        return { ok: false, error: { code: failure.code, message: failure.message, details: failure.details } }
      }
    },
    open(channel, endpoint, payload, signal, uplink) {
      if (channel !== '/api') throw new Error(`d18 carrier: only the /api channel exists, got ${JSON.stringify(channel)}`)
      const { namespace, method } = splitEndpoint(endpoint)
      // `Gateway.stream()` returns a Promise<AsyncIterable>；carrier 的 open 面要求同步
      // 拿到 iterable，所以用一个生成器把 await 收进去。
      const pending = host.typertGateway.stream({
        namespace,
        method,
        args: argsOf(payload),
        peer,
        signal,
        ...(uplink === undefined ? {} : { uplink }),
      })
      return {
        async *[Symbol.asyncIterator]() { yield* await pending },
      }
    },
  }
}
