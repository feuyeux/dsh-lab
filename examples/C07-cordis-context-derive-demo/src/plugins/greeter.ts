/**
 * 形态 ①：类插件（class component）。
 *
 * cordis 的三种组件都归一为 `{ name?, inject?, apply? }` 或可调用 / 可构造对象；
 * 类组件的语义是「构造即 apply」：`new Plugin(ctx, config)` 的构造过程就是挂载，
 * 构造函数里注册的 effect 与 Service 都挂在这个插件的 fiber 上。
 */
import type { Context } from 'cordis'
import { Greeter, type GreetingConfig } from '../contract.ts'

export default class GreeterPlugin extends Greeter {
  constructor(ctx: Context, config: Partial<GreetingConfig> = {}) {
    super(ctx, config)
    this.note('mount:class')
    // 两个 effect：卸载时逆序执行，用来观察「同一 fiber 内 LIFO」
    ctx.effect(() => {
      this.note('effect:class:1')
      return () => this.note('cleanup:class:1')
    })
    ctx.effect(() => {
      this.note('effect:class:2')
      return () => this.note('cleanup:class:2')
    })
  }
}
