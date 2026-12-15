/**
 * 形态 ③：函数插件（function component）。
 *
 * 模块的具名导出 `apply` / `name` / `inject` 会被 loader 整体当作插件；
 * 程序化装配则直接 `ctx.use(apply, config)`。函数签名是 `(ctx, config)`。
 *
 * 这个插件顺带演示 `ctx.accessor`：在 Context 上声明一个带 getter/setter 的属性，
 * 存取都落到本插件闭包里；插件卸载时 accessor 随 effect 一起撤销。
 */
import type { Context } from 'cordis'

export const name = 'ticket'
export const inject = ['greeter']

export interface TicketConfig {
  /** 初始票号；缺省 0 */
  start?: number
}

export function apply(ctx: Context, config: TicketConfig = {}) {
  const journal = ctx.greeter.journal
  journal.push('mount:function')

  let current = config.start ?? 0

  // accessor 本身就是一个 effect：fiber 卸载时从 reflect.props 里删除
  ctx.reflect.accessor('ticket', {
    get() {
      return current
    },
    set(value) {
      current = Number(value)
      return true
    },
  })

  ctx.effect(() => {
    journal.push('effect:function:1')
    return () => journal.push('cleanup:function:1')
  })
  ctx.effect(() => {
    journal.push('effect:function:2')
    return () => journal.push('cleanup:function:2')
  })
}

// 函数形态要求元数据挂在**函数对象**上：`ctx.use(apply)` 读的是 apply.inject。
// loader 走 ESM 模块对象（module.inject），两条路径因此看到同一组元数据。
Object.defineProperty(apply, 'name', { value: name, configurable: true })
Object.assign(apply, { inject })
