/**
 * 两侧的接缝：把包里的两份**手写**制品接到运行时的两个入口上。
 *
 *   Host 侧：`TYPERT`（exports["./typert"]）→ `ctx.typert.register()`
 *            —— 生产环境里这一步由 `@deepseek-ai/dsh-typert-loader` 自动做；
 *            本文件保留同名函数，供不经 boot/loader 的单测直接调用。
 *   Client 侧：`TYPERT_REMOTE`（exports["./remote"]）→ `ctx.remote.$mount()`
 *            的入参 `{ package, descriptors }`。
 *
 * 出题意图：把「手写制品接到运行时入口」这一步摆在明面上——手写的只是「类型 → 描述符」
 *   这一步的产物，校验、注册、派发、挂载全都走上游真代码。
 * 知识点锚点：[K12] 手写制品过的是同一套校验，只是「类型 → 描述符」这一步由人补
 */
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { TYPERT } from '@d18/echo-remote/typert'
import { TYPERT_REMOTE } from '@d18/echo-remote/remote'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-typert-registry'

/**
 * 登记 `@d18/echo-remote` 的 Host 面贡献（等价于 typert-loader 内部那一步）。
 * @param ctx - 宿主 Context（需已挂 `typert`）。
 * @returns registry 的 effect disposer。
 */
export function registerEchoContribution(ctx: Context): () => void {
  // [K12] 手写制品与上游生成物走同一个入口：typert-loader 内部也是 ctx.typert.register(manifest)，
  // 所以这份手写 TYPERT 同样过 validateTypertManifest() 的校验。
  return ctx.typert.register(TYPERT)
}

/**
 * Client 面贡献：`$mount()` 的入参口径。
 * @returns 与生成物 `TYPERT_REMOTE` 同源的贡献对象。
 */
export function echoContribution(): TypertRemoteContribution {
  return { package: TYPERT_REMOTE.package, descriptors: [...TYPERT_REMOTE.descriptors] }
}
