/**
 * 形态 ②：对象插件（object component，`{ apply }`）。
 *
 * 对象可以同时带 `name` / `inject` / `apply`，是「模块整体导出一个对象」的写法；
 * loader 对 `export default { apply }` 的处理与 `ctx.use(object)` 完全等价。
 */
import type { Component, Context } from 'cordis'

const plugin: Component = {
  name: 'audit',

  // grep 得到的是「谁在什么时候听到问候」——事件型消费者，不消费服务能力
  inject: ['greeter'],

  apply(ctx: Context) {
    const journal = ctx.greeter.journal
    journal.push('mount:object')
    // 提供一个空服务，让 pipeline 能声明「我在 audit 之后」；
    // 事件监听顺序因此由依赖决定，而不是由 loader 的并发调度决定。
    ctx.provide('audit', true)
    ctx.on('greeter/greet', (text: string) => {
      journal.push(`heard:${text}`)
    })
    ctx.effect(() => {
      journal.push('effect:object:1')
      return () => journal.push('cleanup:object:1')
    })
    ctx.effect(() => {
      journal.push('effect:object:2')
      return () => journal.push('cleanup:object:2')
    })
  },
}

export default plugin
