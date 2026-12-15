import type { Context } from 'cordis'
import { auditLog } from '../seam.ts'

export const name = 'audit-listener'

export function apply(ctx: Context, config: { tag: string }) {
  ctx.on('notifier/sent', (text) => {
    auditLog.push(`${config.tag}收到 -> ${text}`)
  })
}
