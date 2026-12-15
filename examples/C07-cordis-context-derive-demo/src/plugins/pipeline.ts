/**
 * 形态 ④：嵌套插件（nested component）。
 *
 * 「嵌套」不是第四种组件类型，而是第四种**装配方式**：插件在自己的 apply 里
 * 继续 `ctx.use(...)`，子插件的 fiber 挂父 fiber 上，父 fiber 卸载时级联卸载。
 * 这里用两个匿名对象插件演示「父 → 子」的归属关系。
 *
 * 额外 inject `audit`（由对象插件提供的空服务）：让「听者顺序」由依赖锁定，
 * 而不是由 loader 的并发 import / apply 顺序决定。
 */
import type { Context } from 'cordis'

export const name = 'pipeline'
export const inject = ['greeter', 'audit']

export async function apply(ctx: Context) {
  const journal = ctx.greeter.journal
  journal.push('mount:nested')
  ctx.effect(() => {
    journal.push('effect:nested:1')
    return () => journal.push('cleanup:nested:1')
  })

  // 子插件 ①：把听到的问候原样回显到 journal
  await ctx.use({
    name: 'pipeline/echo',
    inject: ['greeter'],
    apply(ctx: Context) {
      const journal = ctx.greeter.journal
      journal.push('mount:nested/echo')
      ctx.on('greeter/greet', (text: string) => journal.push(`echo:${text}`))
      ctx.effect(() => () => journal.push('cleanup:nested/echo'))
    },
  })

  // 子插件 ②：数一数听到几次问候
  await ctx.use({
    name: 'pipeline/count',
    inject: ['greeter'],
    apply(ctx: Context) {
      const journal = ctx.greeter.journal
      journal.push('mount:nested/count')
      let count = 0
      ctx.on('greeter/greet', () => {
        count += 1
        journal.push(`count:${count}`)
      })
      ctx.effect(() => () => journal.push('cleanup:nested/count'))
    },
  })
}

// 同 ticket：函数形态把 inject 挂在函数对象上；ESM 模块形态用模块导出。
Object.defineProperty(apply, 'name', { value: name, configurable: true })
Object.assign(apply, { inject })
