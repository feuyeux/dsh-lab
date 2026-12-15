/**
 * @d18/echo-remote —— D18 的「自定义服务」：一个 Cordis Service，方法体只做计数与回显。
 * 它同时是 typert 生成链路的输入：`@Remote` 标记的方法会被
 * `@deepseek-ai/dsh-typert-generator` 编译成 `./typert`（Host 描述符）与
 * `./remote`（Client 描述符）两份制品。
 *
 * 出题意图：给「被暴露成 Remote 方法的那一个服务」一个最小实现——服务 key 就是命名空间，
 *   方法体只计数与回显，于是「同一个服务实例被两条入口共享」可以被直接读出来。
 * 知识点锚点：[K12] 手写制品过的是同一套校验，只是「类型 → 描述符」这一步由人补
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

/** 一次 echo 调用的回执。 */
export interface EchoReceipt {
  /** 承载方法的 Cordis 服务 key。 */
  readonly service: string
  /** 原样回显的客户端文本。 */
  readonly message: string
  /** 本进程内第几次调用（从 1 开始）。 */
  readonly calls: number
}

/**
 * 自定义服务 `echoRemote`：本示例唯一的业务服务，也是唯一被暴露成 Remote 的服务。
 * @typert service echoRemote
 */
export default class EchoRemote extends TypertRemoteService {
  private calls = 0

  /**
   * 注册 `echoRemote` 服务。
   * @param ctx - 所属 Cordis 上下文。
   */
  constructor(ctx: Context) {
    super(ctx, 'echoRemote')
  }

  /**
   * 回显一条消息，并报告这是本进程的第几次调用。
   * @param message - 客户端传入的文本，原样回显。
   * @returns 回执：服务 key、原样消息、调用序号。
   */
  @Remote
  echo(message: string): EchoReceipt {
    this.calls += 1
    return { service: this.name, message, calls: this.calls }
  }
}
