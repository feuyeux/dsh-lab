/**
 * meter —— namespace `meter` 的宿主插件。
 *
 * 它是本示例的「观察对象 A」：一个 profile entry（bundle 层 insert 的行），
 * 一个 schemastery Config，四种字段各司其职：
 *
 *   sampleIntervalMs  z.number()…volatile()   —— 数值 + 范围约束，可原地热更新
 *   mode              z.union([...])…volatile() —— 枚举约束（写 'turbo' 会被 schema 拒绝）
 *   token             z.string().role('secret').volatile() —— 跨 wire 必脱敏
 *   label             z.string()              —— 普通字段，改它只能整行重挂载
 *
 * 插件内部把 volatile 字段当**活引用**读（`.get()`）：Loader 在 volatile-only
 * 更新时把新值 commit 进这些引用，实例与 fiber 都不重建。
 *
 * @module d19-settings-demo/bundle/meter
 */
import { Service, type Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 采样插件；entry id = `meter` = settings namespace。 */
    meter: Meter
  }
}

/** Config 的运行时类型：volatile 字段在插件里是活引用。 */
export interface Config {
  /** 采样间隔（毫秒）。 */
  sampleIntervalMs: Volatile<number>
  /** 采样模式，枚举。 */
  mode: Volatile<'fast' | 'idle'>
  /** 上游 token：secret，不进任何跨 wire 视图。 */
  token: Volatile<string | undefined>
  /** 普通字段：不参与热更新。 */
  label: string
}

/** 一次观察：实例身份、fiber 身份、volatile 提交次数与当前值。 */
export interface MeterSnapshot {
  /** 本实例的身份；entry 重挂载会换新值。 */
  readonly instanceId: string
  /** 本实例所属 fiber 的 uid；重挂载会换新值。 */
  readonly fiberUid: number
  /** 本实例收到的 `loader/volatile-update` 次数。 */
  readonly volatileUpdates: number
  /** 最近一次 volatile 提交的字段路径。 */
  readonly lastVolatilePaths: readonly string[]
  /** 当前配置的纯值快照；secret 只给「是否已设置」。 */
  readonly values: {
    readonly sampleIntervalMs: number
    readonly mode: string
    readonly label: string
    readonly tokenSet: boolean
  }
}

export default class Meter extends Service {
  static Config = z.object({
    sampleIntervalMs: z.number().step(1).min(50).max(60_000).default(1000).volatile(),
    mode: z.union(['fast', 'idle']).default('fast').volatile(),
    token: z.string().role('secret').volatile(),
    label: z.string().default('meter'),
  })

  /** 类级计数：每 apply 一次 +1，用来区分「热更新」与「重挂载」（确定值，便于双运行时逐行比对）。 */
  private static instances = 0
  readonly instanceId = `meter#${++Meter.instances}`
  /** 构造时捕获的 fiber uid；服务实例上的 `ctx.fiber` 会被 tracker 重绑到调用方，不能事后读。 */
  readonly fiberUid: number
  private volatileUpdates = 0
  private lastVolatilePaths: readonly string[] = []

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'meter')
    this.fiberUid = ctx.fiber.uid ?? 0
    // Loader 只在 volatile-only 更新成功提交后发这个事件；普通字段改动不会发。
    ctx.on('loader/volatile-update', (paths) => {
      this.volatileUpdates += 1
      this.lastVolatilePaths = paths.map((path) => path.join('.'))
    })
  }

  /** 当前观察。 */
  snapshot(): MeterSnapshot {
    return {
      instanceId: this.instanceId,
      fiberUid: this.fiberUid,
      volatileUpdates: this.volatileUpdates,
      lastVolatilePaths: this.lastVolatilePaths,
      values: {
        sampleIntervalMs: this.config.sampleIntervalMs.get(),
        mode: this.config.mode.get(),
        label: this.config.label,
        tokenSet: (this.config.token.get() ?? '').length > 0,
      },
    }
  }

  /** 打印一行当前值（secret 只报是否已设置）。 */
  report(): string {
    const { values } = this.snapshot()
    return `[meter] interval=${values.sampleIntervalMs}ms mode=${values.mode} label=${values.label} token=${values.tokenSet ? '<set>' : '<unset>'}`
  }
}
