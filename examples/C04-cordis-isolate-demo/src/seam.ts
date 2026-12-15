import { Service } from 'cordis'
import type { Context } from 'cordis'

declare module 'cordis' {
  interface Context {
    notifier: Notifier
    logbook: { label: string }
  }
  interface Events {
    'notifier/sent'(text: string): void
  }
}

/** 审计记录本：监听器收到 notifier/sent 时记一笔，供场景③当场核对是谁听见了事件。 */
export const auditLog: string[] = []

/**
 * 通知服务（继承 Service）：
 * - 构造时注册为 ctx.notifier；
 * - send() 通过 this.ctx.emit(this, ...) 派发事件，Service 基类会按 notifier 的 isolate 键过滤监听器。
 */
export class Notifier extends Service {
  readonly channel: string

  constructor(ctx: Context, channel: string) {
    super(ctx, 'notifier')
    this.channel = channel
  }

  send(message: string): string {
    const text = `[${this.channel}] ${message}`
    this.ctx.emit(this, 'notifier/sent', text)
    return text
  }
}
