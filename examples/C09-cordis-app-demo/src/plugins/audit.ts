import type { Context } from 'cordis'

/**
 * 消费者：只记录事实，不参与业务。
 *
 * 这是事件与服务的分界（C01 篇 §6）：审计方要的是「发生了什么」，所以订阅事件；
 * 它不需要 queue 的能力，因此不必 inject 业务服务。
 *
 * 本文件同样不 import queue 实现。
 */
export const inject: string[] = []

/** 审计记录：本次运行收到的全部事实。 */
export const records: string[] = []

export function apply(ctx: Context): void {
  ctx.on('queue/enqueued', ({ task }) => {
    records.push(`enqueued ${task.id}`)
  })
  ctx.on('queue/finished', ({ task }) => {
    records.push(`finished ${task.id} ${task.state}`)
  })
}
