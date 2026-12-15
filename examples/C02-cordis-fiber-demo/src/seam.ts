/** runner 与各插件共享的观测记录与类型增强（seam）。 */

/** apply 计数。 */
export const counters = { applies: 0 }
/** effect 的挂载 / 撤销顺序。 */
export const order: string[] = []
/** 闹钟触发记录。 */
export const fired: string[] = []

declare module 'cordis' {
  interface Context {
    tick: { n: number }
  }
  interface Events {
    'lab/ping'(): void
  }
}
