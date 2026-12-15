/**
 * isolate 对照面 —— 同一个服务名在两个命名 realm 各一份。
 *
 * 这段代码只回答一个问题：`ctx.isolate('name')` 改的是**服务可见性**
 * （cordis 的服务存储按 isolate key 分桶，同名服务每个 realm 一份实现），
 * 而 `dsh-scope` 完全不碰服务存储。两段代码并列，README 里给对照表：
 * 别把 scope 当 isolate 用。
 *
 * 出题意图：给「scope ≠ isolate」一个能抛错作证的对照面——两个 realm 各注册一份
 *   同名服务（落在两个桶里，所以能共存），再在 scope 里注册同名服务就会直接撞上
 *   realm 的实现（scope 不分桶），这一抛就是证据。
 * 知识点锚点：[K12]（编号见 README「0 知识点清单」）
 *
 * @module dsh-lab/d17/isolate
 */

import { Context, Service } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** isolate realm 里的那份配置；realm 外读到 `undefined`。 */
    labConfig: LabConfig
  }
}

/** 服务名只写一次，isolate() 与断言都引用它。 */
export const LAB_CONFIG = 'labConfig' as const

/**
 * 一份只带标签的配置服务：用来观察「同名服务在几个 realm 里有几份」。
 *
 * `static provide` 让 `Service` 构造器把实现登记到 `ctx` 所在的 isolate 桶；
 * 桶的 key 来自 `ctx[Context.isolate]`，所以 realm 不同、实现就不同。
 */
export class LabConfig extends Service {
  static readonly provide = LAB_CONFIG

  constructor(ctx: Context, readonly tag: string) {
    super(ctx, LAB_CONFIG)
  }
}

/** 两个 realm 的实验台。 */
export interface RealmPair {
  /** 根上下文：没有 isolate，也没有 labConfig。 */
  readonly root: Context
  /** 第一个命名 realm。 */
  readonly realmA: Context
  /** 第二个命名 realm。 */
  readonly realmB: Context
  /** realm A 里的实现（`ctx.get()` 每次返回一个 traceable 代理，比较请用 tag）。 */
  readonly configA: LabConfig
  /** realm B 里的实现（同上）。 */
  readonly configB: LabConfig
  /** 回收整棵树。 */
  dispose(): Promise<void>
}

/**
 * 在同一 root 下开两个 `isolate('labConfig')` realm，各注册一份 `LabConfig`。
 *
 * 两个 realm 的 isolate key 是两个不同的 symbol，服务存储因此各存一份实现；
 * root 自己的桶里没有这个 key，所以 `root.get('labConfig')` 读不到。
 * @returns 两个 realm 及其实现。
 */
// [K12] scope ≠ isolate：isolate() 只在 context 的 isolate 字典上 shadow 一个
// symbol，服务存储按这个 symbol 分桶——所以同名服务在两个 realm 里能各有一份；
// createScope() 全部动作只是加一个 Symbol 标签，不分桶、不改服务可见性。
export async function createRealmPair(): Promise<RealmPair> {
  const root = new Context()
  const realmA = root.isolate(LAB_CONFIG)
  const realmB = root.isolate(LAB_CONFIG)

  // 插件加载是异步的：await 到 fiber 落地，服务才处于 ACTIVE 可读状态。
  await realmA.plugin(LabConfig, 'realm-a')
  await realmB.plugin(LabConfig, 'realm-b')

  const configA = realmA.get(LAB_CONFIG)
  const configB = realmB.get(LAB_CONFIG)
  if (configA === undefined || configB === undefined) {
    throw new Error('realm 里的 labConfig 没有落地：插件未激活')
  }

  return {
    root,
    realmA,
    realmB,
    configA,
    configB,
    async dispose(): Promise<void> {
      await root.fiber.dispose()
    },
  }
}
