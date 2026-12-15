/**
 * 极简通知插件：只把「收到的 channel」通过事件报给演示脚本，
 * 让读者运行后直接看到「哪个配置生效了、哪个插件重启或卸载了」。
 */
import type { Context } from 'cordis'
import { Spec } from '@cordisjs/spec'

export interface NotifierEvent {
  type: 'apply' | 'dispose'
  id: string
  channel: string
}

declare module 'cordis' {
  interface Events {
    'notifier/event'(event: NotifierEvent): void
  }
}

export const name = 'notifier'

export interface Config {
  channel?: string
}

export function apply(ctx: Context, config: Config = {}) {
  const id = ctx[Spec.key]?.config.id ?? '?'
  const channel = config.channel ?? ''
  ctx.emit('notifier/event', { type: 'apply', id, channel })
  ctx.effect(() => () => {
    ctx.emit('notifier/event', { type: 'dispose', id, channel })
  })
}
