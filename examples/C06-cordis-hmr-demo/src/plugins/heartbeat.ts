import type { Context } from 'cordis'
import { logApply } from '../seam.ts'

export const name = 'heartbeat'

let applies = 0

/** 与 pricing 无依赖关系：HMR 热更新 pricing 时它应纹丝不动（apply 保持 #1）。 */
export function apply(_ctx: Context) {
  applies += 1
  logApply('heartbeat', applies, `   [heartbeat] apply #${applies}（与 pricing 无关）`)
}
