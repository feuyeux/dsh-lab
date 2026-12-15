import type { Context } from 'cordis'

declare module 'cordis' {
  interface Context {
    mailer: { channel: string }
  }
}

export const name = 'reporter'

/** 插件代码本身不写 inject：依赖由 cordis.yml 的配置行追加（生成 outer / inner 两层 Fiber）。 */
const applies = new Map<string, number>()

export function apply(ctx: Context, config: { task: string }) {
  const count = (applies.get(config.task) ?? 0) + 1
  applies.set(config.task, count)
  console.log(`   [reporter:${config.task}] apply #${count}，发信渠道 = ${ctx.mailer.channel}`)
}
