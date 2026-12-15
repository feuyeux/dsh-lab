import type { Context } from 'cordis'
import { Notifier } from '../seam.ts'

export const name = 'notifier-provider'

export function apply(ctx: Context, config: { channel: string }) {
  new Notifier(ctx, config.channel)
}
