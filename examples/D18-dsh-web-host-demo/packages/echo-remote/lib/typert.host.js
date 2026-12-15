/* 手写制品，不是生成物 —— 生成链路在本仓的关断点见 README §5（scripts/probe-typert.ts 可复现）。
 * 形状刻意对齐上游真实生成物：同目录往上找 @deepseek-ai/dsh-api-remote-access/lib/typert.host.js
 * （那个文件才是 `dsh-typert-generator` 写的）。差别只有两处：spec 是手写的、没有 schema 工厂。
 *
 * 消费方：`@deepseek-ai/dsh-typert-loader` 通过 package.json 的 exports["./typert"] 导入本文件，
 * 校验 `TYPERT` 的形状后交给 `ctx.typert.register()`。
 */
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'

/** 手写：参数 `message` 的 strict codec（生成器会从 TS 类型推导出这一段）。 */
const stringCodec = {
  mode: 'strict',
  typeSymbol: 'string',
  create: () => z.string(),
}

/** 手写：结果 `EchoReceipt` 的 strict codec，字段与 src/index.ts 的同名接口逐字对应。 */
const receiptCodec = {
  mode: 'strict',
  typeSymbol: 'EchoReceipt',
  create: () => z.object({
    service: z.string(),
    message: z.string(),
    calls: z.number(),
  }),
}

/** 方法与 wire 事实表；键是 `<namespace>/<method>`。 */
const info = createTypertRemoteInfo({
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
        description: '客户端传入的文本，原样回显。',
        codec: stringCodec,
        strictCodec: stringCodec,
      }],
      result: receiptCodec,
    },
  },
}, z)

/** Host 面贡献：face/package/schemas/model/invocations 五件套。 */
export const TYPERT = {
  package: '@d18/echo-remote',
  face: 'host',
  schemas: [],
  model: { services: [], events: [], objects: [] },
  get invocations() { return info.descriptors },
}

export default TYPERT
