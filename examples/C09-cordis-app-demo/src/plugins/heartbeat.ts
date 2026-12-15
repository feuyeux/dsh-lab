import type { Context } from 'cordis'

/**
 * 心跳：定时器也是 effect。
 *
 * `ctx.interval` 挂在 `ctx.effect` 上——插件卸载时定时器自动清除，
 * 不会留下一个还在跑的回调指向已卸载的插件（这是「注册是可逆副作用」的直接推论）。
 *
 * 它 inject `std:timer`（rc.14 的服务键带 `std:` 前缀），因此要等 timer 插件就位。
 */
export const inject = ['std:timer']

/** 心跳次数：用于场景里断言定时器真的在跑。 */
export const beats: number[] = []

/** 心跳回调：参数是累计次数。 */
type BeatListener = (total: number) => void

const listeners = new Set<BeatListener>()

/**
 * 订阅之后的心跳，返回退订函数。
 *
 * 场景③ 靠它**按次数**等待，而不是睡固定毫秒再去数：墙钟计数在快机器上是 4、
 * 慢机器上是 3，落盘输出（runtime/out-*.txt）就不可比对了。按次数等待把
 * 「等多久」换成「等到第几次」，跨平台、跨机器都稳定。
 */
export function onBeat(listener: BeatListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function apply(ctx: Context): void {
  ctx.logger.info('heartbeat：开始')
  ctx.interval(() => {
    beats.push(beats.length + 1)
    ctx.logger.debug(`heartbeat 第 ${beats.length} 次`)
    for (const listener of [...listeners]) listener(beats.length)
  }, 50)
  // 定时器随 fiber 回收，探针集合也要一起清掉，避免场景结束后还持有闭包。
  ctx.effect(() => () => listeners.clear())
}
