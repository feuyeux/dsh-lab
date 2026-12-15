import type { Context } from 'cordis'

declare module 'cordis' {
  interface Context {
    mailer: { channel: string }
  }
}

export const name = 'mailer'

let applies = 0

export function apply(ctx: Context, config: { channel: string }) {
  applies += 1
  console.log(`   [mailer] apply #${applies}，渠道 = ${config.channel}`)
  ctx.provide('mailer', { channel: config.channel })
}
