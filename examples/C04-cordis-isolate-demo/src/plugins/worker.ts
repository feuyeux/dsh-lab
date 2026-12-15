import type { Context } from 'cordis'

export const name = 'sandbox-worker'
export const inject = ['logbook']

/** 生命周期探针：只要 logbook 没被隔离到空键上，就能穿透拿到 root 的全局日志本并正常启动。 */
export function apply(ctx: Context) {
  console.log(`   [sandbox-worker] 启动成功，使用 = ${ctx.logbook.label}`)
}
