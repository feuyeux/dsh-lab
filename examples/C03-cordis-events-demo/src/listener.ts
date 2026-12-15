import type { Context } from 'cordis'
import { hits } from './seam.ts'

export const name = 'listener-plugin'

export function apply(ctx: Context) {
  ctx.on('lab/ping', () => hits.push('普通'))
  // 前置监听器
  ctx.on('lab/ping', () => hits.push('prepend'), { prepend: true })
  ctx.once('lab/ping', () => hits.push('once'))
}