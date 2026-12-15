import type { Context } from 'cordis'

/**
 * 消费者：声明依赖 queue，等它就绪才开始工作。
 *
 * `inject = ['queue']` 是「我要用它完成我的工作」——强依赖：
 * queue 没就绪时本插件停在 PENDING，apply() 根本不会被调用。
 *
 * 注意本文件**没有 import queue 实现**：它只 import 类型（编译期擦除），
 * 运行时靠 inject 拿到服务。
 */
export const inject = ['queue']

/** worker 处理过的任务结果——runner 读它验证行为。 */
export const results: { id: string; state: string; result?: string }[] = []

/** 处理一条任务：成功返回结果字符串，抛错则算失败。 */
function process(body: string): string {
  if (body.startsWith('fail:')) throw new Error(`任务失败：${body.slice(5)}`)
  return body.toUpperCase()
}

/**
 * 挂载后订阅事件。
 *
 * 监听器用 `ctx.on` 注册，它本身就是一个**可逆副作用**：
 * 插件卸载时自动注销，不会留下悬垂监听。
 */
export function apply(ctx: Context): void {
  ctx.logger.info('worker：已就位，等待任务')

  ctx.on('queue/enqueued', ({ task }) => {
    // 事件是同步派发的：这里抛错不会影响 provider 那边（emit 不接异常）。
    try {
      const result = process(task.body)
      ctx.logger.info(`worker：任务 ${task.id} 完成`)
      ctx.queue.settle(task, 'done', result)
      results.push({ id: task.id, state: 'done', result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`worker：任务 ${task.id} 失败`)
      ctx.queue.settle(task, 'failed', message)
      results.push({ id: task.id, state: 'failed', result: message })
    }
  })
}
