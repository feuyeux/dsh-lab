/**
 * 手写的客户端契约（**不是**生成物）：声明合并 `TypertRemoteMap` /
 * `TypertRemoteNamespaceMap`，让 `ctx.remote.echoRemote.echo()` 有类型。
 *
 * 生成物 `typert.remote-client.d.ts` 做的正是同一件事；本示例因为生成链路
 * 在 `@Remote` 符号识别这一步断开（见 `echo-descriptor.ts` 头注释），
 * 这一段由人补齐。它们的对应关系写死在 README 的「生成 vs 手写」表里。
 *
 * 出题意图：把「类型从哪来」这件事与「运行时怎么跑」分开——这一行是人补的声明合并，
 *   而校验、注册、派发、调用全走上游真代码。
 * 知识点锚点：[K12] 手写制品过的是同一套校验，只是「类型 → 描述符」这一步由人补
 */
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { EchoReceipt } from '@d18/echo-remote'

declare module '@deepseek-ai/dsh-typert-protocol' {
  // [K12] 手写的客户端类型：生成物 typert.remote-client.d.ts 做的正是同一件事。
  // 断点在「@Remote 符号识别」，所以这一段由人补齐——运行时链路不受影响。
  interface TypertRemoteMap {
    /** 手写：`<namespace>/<method>` → 方法签名。 */
    'echoRemote/echo': (message: string) => Promise<RemoteResult<EchoReceipt>>
  }
  interface TypertRemoteNamespaceMap {
    /** 手写：命名空间挂在 `ctx.remote` 上。 */
    echoRemote: import('@deepseek-ai/dsh-typert-protocol').TypertRemoteNamespace<'echoRemote'>
  }
}

export type { EchoReceipt }
