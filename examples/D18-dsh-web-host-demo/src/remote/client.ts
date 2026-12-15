/**
 * Client 侧：一棵**独立**的 Cordis 树（不与宿主共享 ctx），装三样东西——
 * `installConnection`（carrier 面）+ `dsh-typert-registry/client`（Client 反射根）
 * + `dsh-api-gateway/client`（`ctx.remote`）——然后 `$mount()` 生成的贡献。
 *
 * 这一整段是**真链路**：`$mount` → 命名空间子服务 → `connection.rpc.call` →
 * 进程内 carrier → `ctx.typertGateway.invoke` → 业务方法。
 *
 * 出题意图：把「Client 侧的门面从哪来」讲清楚——Client 是**独立**的一棵树，
 *   `ctx.remote.*` 在 `$mount()` 之前根本不存在，卸载后整组消失。
 * 知识点锚点：[K9] Client 是独立的 Cordis 树，$mount() 之前 ctx.remote.* 不存在
 */
import { Context } from '@deepseek-ai/cordis'
import {
  apply as installRemoteClient,
  inject as remoteClientInject,
} from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { apply as installTypertClient, inject as typertClientInject } from '@deepseek-ai/dsh-typert-registry/client'
import { createInProcessCarrier } from './carrier.ts'
import { echoContribution } from './host-contribution.ts'
// 只为让手写的客户端契约（声明合并）进入本程序。
import './contract.ts'

/** 挂好的 Client 树。 */
export interface RemoteClient {
  /** Client 根 Context；`ctx.remote.echoRemote.echo()` 由本树提供。 */
  readonly ctx: Context
  /** 卸载 `$mount` 的贡献（命名空间与具体方法一起消失）。 */
  readonly unmount: () => Promise<void>
}

/**
 * 起一棵 Client 树并挂载 `@d18/echo-remote` 的 Remote 贡献。
 * @param host - 宿主 Context；carrier 直接指向它的 `typertGateway`。
 * @param options - `interactions`：默认 `none`（被动 Client，不开任何 socket）。
 * @returns 挂好的 Client 树。
 */
export async function mountRemoteClient(
  host: Context,
  options: { interactions?: 'none' | 'answer' } = {},
): Promise<RemoteClient> {
  const ctx = new Context()
  // passive Client：只有 unary，没有 $events 生命周期流，因此不碰网络。
  installConnection(ctx, {
    interactions: options.interactions ?? 'none',
    transport: { rpc: createInProcessCarrier(host) },
  })
  await ctx.plugin({ apply: installTypertClient, inject: typertClientInject })
  await ctx.plugin({ apply: installRemoteClient, inject: remoteClientInject })
  // [K9] $mount() 之后 ctx.remote.* 才存在：它按 namespace 建追踪子服务，
  // 卸载（unmount）时整组消失——门面是挂载出来的，不是树自带的。
  const unmount = await ctx.remote.$mount(echoContribution())
  return { ctx, unmount }
}
