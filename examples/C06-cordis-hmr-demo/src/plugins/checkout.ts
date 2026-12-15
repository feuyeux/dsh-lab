import type { Context } from 'cordis'
import type {} from '../seam.ts'
import { logApply } from '../seam.ts'

export const name = 'checkout'
export const inject = ['pricing']

let applies = 0

export function apply(ctx: Context) {
  applies += 1
  logApply('checkout', applies, `   [checkout] apply #${applies}，结账折扣 = ${ctx.pricing.rate}`)
}
