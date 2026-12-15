/**
 * 契约：greeter 服务 + Context 上的元数据 / accessor / mixin 声明。
 *
 * 这些声明只服务本示例的观测，不引入实现：
 * - `greeter` 的配置通过 `Service.resolveIntercept()` 现算，因此可以被
 *   派生 context 上的 `ctx.intercept('greeter', …)` 改写；
 * - `label` 是 `ctx.extend(meta)` 携带的元数据，沿 context 原型链继承；
 * - `ticket` 由 accessor 插件声明，`next` / `value` 由 mixin 插件并到 Context。
 */
import { Service } from 'cordis'
import type { Context } from 'cordis'

export interface GreetingConfig {
  /** 问候语前缀，例如 Hello */
  salutation: string
  /** 句末标点，例如 ! */
  punctuation: string
}

export const DEFAULT_GREETING: GreetingConfig = {
  salutation: 'Hello',
  punctuation: '!',
}

/**
 * 一条可被拦截的问候服务。
 *
 * 配置不在构造时冻结，而是每次调用 `config()` 时用 `Service.resolveIntercept()`
 * 从**访问方**的 context 链上现算——这正是 `ctx.intercept` 能改写
 * 「别的插件看到的值」的前提（源码：service.ts:57-78）。
 */
export class Greeter extends Service<GreetingConfig> {
  /** 每棵根 context 一份：装配与事件顺序的可观察记录。 */
  readonly journal: string[] = []

  /** 插件 config 里的默认值；与拦截值分开保存，合并顺序见 config()。 */
  readonly defaults: Partial<GreetingConfig>

  constructor(ctx: Context, defaults: Partial<GreetingConfig> = {}) {
    super(ctx, 'greeter')
    // Node 的 strip-only 类型擦除不支持参数属性，所以显式赋值
    this.defaults = defaults
  }

  note(line: string) {
    this.journal.push(line)
  }

  /** 合并顺序（低 → 高）：内置默认值 < 插件 config < 注入声明 < 拦截值。 */
  config(): GreetingConfig {
    return { ...DEFAULT_GREETING, ...this.defaults, ...this[Service.resolveIntercept]() }
  }

  /** 纯函数预览：只读配置，不广播事件。 */
  preview(name: string) {
    const { salutation, punctuation } = this.config()
    return `${salutation}, ${name}${punctuation}`
  }

  /** 有副作用：广播 `greeter/greet`，监听者据此追加 journal。 */
  greet(name: string) {
    const text = this.preview(name)
    this.ctx.emit('greeter/greet', text)
    return text
  }
}

declare module 'cordis' {
  interface Context {
    /** 服务：由 class 形态插件提供 */
    greeter: Greeter
    /** 元数据：由 `ctx.extend({ label })` 派生，父 context 的值不受子影响 */
    label: Label
    /** accessor：由 function 形态插件声明 getter / setter */
    ticket: number
    /** mixin：把 Counter 服务的方法与字段并到 Context 上 */
    counter: { next(): number; value: number }
    next(): number
    value: number
  }

  interface Events {
    /** 一次问候已经发生；载荷是最终文本 */
    'greeter/greet'(text: string): void
  }
}

export interface Label {
  topic: string
  depth: number
}
