/**
 * greeter —— namespace `greeter` 的宿主插件。
 *
 * 与 meter 对称的第二个 profile entry：字符串 + 枚举的 volatile 字段、
 * 一个 `role('secret')` 字段、一个普通字段。两个 namespace 是
 * 「namespace = profile entry id」这条映射的最小证据。
 *
 * @module d19-settings-demo/bundle/greeter
 */
import { Service, type Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 问候语插件；entry id = `greeter` = settings namespace。 */
    greeter: Greeter
  }
}

/** Config 的运行时类型：volatile 字段在插件里是活引用。 */
export interface Config {
  /** 问候语主体。 */
  greeting: Volatile<string>
  /** 句末标点，枚举。 */
  punctuation: Volatile<'.' | '!' | '?'>
  /** 签名 token：secret。 */
  token: Volatile<string | undefined>
  /** 普通字段：不参与热更新。 */
  label: string
}

/** 一次观察。 */
export interface GreeterSnapshot {
  /** 本实例身份；重挂载会换新值。 */
  readonly instanceId: string
  /** 本实例所属 fiber 的 uid。 */
  readonly fiberUid: number
  /** 本实例收到的 `loader/volatile-update` 次数。 */
  readonly volatileUpdates: number
  /** 最近一次 volatile 提交的字段路径。 */
  readonly lastVolatilePaths: readonly string[]
  /** 当前配置的纯值快照；secret 只给「是否已设置」。 */
  readonly values: {
    readonly greeting: string
    readonly punctuation: string
    readonly label: string
    readonly tokenSet: boolean
  }
}

export default class Greeter extends Service {
  static Config = z.object({
    greeting: z.string().min(1).default('hello').volatile(),
    punctuation: z.union(['.', '!', '?']).default('!').volatile(),
    token: z.string().role('secret').volatile(),
    label: z.string().default('greeter'),
  })

  /** 类级计数：每 apply 一次 +1，用来区分「热更新」与「重挂载」（确定值，便于双运行时逐行比对）。 */
  private static instances = 0
  readonly instanceId = `greeter#${++Greeter.instances}`
  /** 构造时捕获的 fiber uid。 */
  readonly fiberUid: number
  private volatileUpdates = 0
  private lastVolatilePaths: readonly string[] = []

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'greeter')
    this.fiberUid = ctx.fiber.uid ?? 0
    ctx.on('loader/volatile-update', (paths) => {
      this.volatileUpdates += 1
      this.lastVolatilePaths = paths.map((path) => path.join('.'))
    })
  }

  /** 当前观察。 */
  snapshot(): GreeterSnapshot {
    return {
      instanceId: this.instanceId,
      fiberUid: this.fiberUid,
      volatileUpdates: this.volatileUpdates,
      lastVolatilePaths: this.lastVolatilePaths,
      values: {
        greeting: this.config.greeting.get(),
        punctuation: this.config.punctuation.get(),
        label: this.config.label,
        tokenSet: (this.config.token.get() ?? '').length > 0,
      },
    }
  }

  /** 渲染当前的问候语。 */
  render(): string {
    return `${this.config.greeting.get()}${this.config.punctuation.get()}`
  }

  /** 打印一行当前值。 */
  report(): string {
    const { values } = this.snapshot()
    return `[greeter] text=${this.render()} label=${values.label} token=${values.tokenSet ? '<set>' : '<unset>'}`
  }
}
