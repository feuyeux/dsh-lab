/* 手写制品，不是生成物（原因见 README §5）。上游同款是
 * `@deepseek-ai/dsh-api-remote-access/lib/typert.remote-client.js`。
 *
 * 这一份是 Host-for-Client 面：`ctx.remote.$mount()` 吃它的 `descriptors`。
 * 它与 typert.host.js 共享同一份 spec，但没有 `input()/invoke()` 之外的东西，
 * 也不许出现 Client 侧类型推导的产物。
 */
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'

const stringCodec = {
  mode: 'strict',
  typeSymbol: 'string',
  create: () => z.string(),
}

const receiptCodec = {
  mode: 'strict',
  typeSymbol: 'EchoReceipt',
  create: () => z.object({
    service: z.string(),
    message: z.string(),
    calls: z.number(),
  }),
}

/** Client 面描述符：`$mount({ package, descriptors })` 的入参来源。 */
export const TYPERT_REMOTE = createTypertRemoteInfo({
  package: '@d18/echo-remote',
  methods: {
    'echoRemote/echo': {
      service: 'echoRemote',
      invocation: { kind: 'direct' },
      description: '回显一条消息，并报告这是本进程的第几次调用。',
      parameters: [{
        name: 'message',
        wire: 'message',
        source: 'json',
        codec: stringCodec,
        strictCodec: stringCodec,
      }],
      result: receiptCodec,
    },
  },
}, z)

export default TYPERT_REMOTE
