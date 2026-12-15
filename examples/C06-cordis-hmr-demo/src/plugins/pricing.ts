import type { Context } from 'cordis'
import type {} from '../seam.ts'
import { logApply } from '../seam.ts'

export const name = 'pricing'
export const rate = '9折'

let applies = 0

export function apply(ctx: Context) {
  applies += 1
  logApply('pricing', applies, `   [pricing] 上线，当前折扣 = ${rate}`)
  ctx.provide('pricing', { rate })
}
