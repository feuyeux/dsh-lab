import type { Context } from 'cordis'

export const name = 'logbook-provider'

export function apply(ctx: Context, config: { label: string }) {
  ctx.provide('logbook', { label: config.label })
}
