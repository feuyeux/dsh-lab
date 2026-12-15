/**
 * runner 与测试共用的最小探针，避免「演示一份、断言另一份」的漂移。
 *
 * 注意：这里只用 Node 的 strip-only 类型擦除能处理的语法（没有参数属性 / enum），
 * 因为 cordis 的 loader 直接用 `import()` 跑 .ts，不经 tsx。
 */
import { Service } from 'cordis'
import type { Component, Context } from 'cordis'

/** 一个只关心「我读到什么」的读者：把 greeter 的预览结果推进 sink。 */
export function createConsumer(name: string, sink: string[]): Component {
  return {
    name,
    inject: ['greeter'],
    apply(ctx: Context) {
      sink.push(ctx.greeter.preview('cordis'))
    },
  }
}

/** 带注入声明的读者：fiber.inject 里的配置是 resolveIntercept 的最低优先级。 */
export function createInjectedConsumer(sink: string[]): Component {
  return {
    name: 'fixture/injected',
    inject: { greeter: { salutation: 'Hey' } },
    apply(ctx: Context) {
      sink.push(ctx.greeter.preview('cordis'))
    },
  }
}

/** mixin 的源服务：value 字段 + next() 方法。 */
export class Counter extends Service {
  value = 0

  next() {
    return ++this.value
  }

  constructor(ctx: Context) {
    super(ctx, 'counter')
  }
}

/** 在一个 fiber 里提供 Counter，并把 next / value 并到 Context。 */
export function mountCounter(ctx: Context) {
  new Counter(ctx)
  ctx.reflect.mixin('counter', ['next', 'value'])
}
