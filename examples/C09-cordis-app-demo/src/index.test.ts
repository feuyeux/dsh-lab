import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from 'cordis'
import type {} from '@cordisjs/timer'
import { MemoryQueue } from './plugins/queue.ts'
import * as worker from './plugins/worker.ts'
import * as audit from './plugins/audit.ts'
import { records } from './plugins/audit.ts'

/**
 * 断言就是这篇示例的「规格」。
 *
 * C01–C08 也各自带断言；本篇的不同在于：它把一个应用跨插件的协作钉成断言
 * （入队即处理、失败路径、事件记录、卸载回收），而不只是单个机制。
 *
 * 注意两点机制：
 *   ① `ctx.use()` 是异步应用——apply 在微任务里才被调用，挂载后要等一拍再断言；
 *   ② 想在插件里读 `ctx.queue`，插件必须声明 `inject = ['queue']`——
 *      用真实的 worker / audit 模块（它们各自声明了正确的 inject），
 *      而不是内联函数（函数形态没有 inject，读服务会报「without inject」）。
 */
async function mountApp(): Promise<Context> {
  const ctx = new Context()
  // 与 cordis.yml 同一批插件：ESM 导出整体就是一个插件定义。
  ctx.use(MemoryQueue)
  ctx.use(worker)   // 自带 inject = ['queue']
  ctx.use(audit)    // 只订阅事件，不需要 inject
  // 等所有插件就位：use 是异步应用，不等就断言会看到空结果。
  await new Promise((resolve) => setTimeout(resolve, 20))
  return ctx
}

test('入队后任务立刻被处理：emit 是同步的', async () => {
  const ctx = await mountApp()
  const task = ctx.queue.enqueue('hello')
  assert.equal(task.state, 'done')
  assert.equal(ctx.queue.get('t1')?.result, 'HELLO')
})

test('provider 与消费者互不 import：worker 只靠 inject 拿到服务', async () => {
  // worker 模块声明了 inject = ['queue']——它不 import queue 的实现，
  // 只 import 类型（编译期擦除），运行时靠 inject 拿到服务。
  assert.ok(worker.inject.includes('queue'), 'worker 应声明 inject = ["queue"]')
  const ctx = await mountApp()
  assert.equal(typeof ctx.queue.enqueue, 'function')
})

test('事件广播的事实与 audit 记录一致', async () => {
  records.length = 0
  const ctx = await mountApp()
  const task = ctx.queue.enqueue('x')
  assert.deepEqual(records, [`enqueued ${task.id}`, `finished ${task.id} done`])
})

test('audit 不 inject 业务服务也能收到事件', async () => {
  records.length = 0
  const ctx = await mountApp()
  ctx.queue.enqueue('y')
  // audit 只订阅事件，不需要 queue 的能力——这正是事件与服务的分界。
  assert.equal(records.length, 2)
  assert.ok(records[0].startsWith('enqueued'))
})

test('卸载整棵树后 effect 全部回收', async () => {
  const ctx = await mountApp()
  ctx.queue.enqueue('z')
  assert.ok(ctx.queue.list().length > 0)
  await ctx.fiber.dispose()
  // 整棵树倒掉后，所有 effect 都已撤销；再读服务应报「inactive context」或 undefined。
  assert.equal(ctx.queue === undefined, true)
})

test('effect 是可逆的：卸载 fiber 后定时回调不再触发', async () => {
  const ticks: number[] = []
  const ctx = new Context()
  const impl = ctx.registry.use((app: Context) => {
    // 不用 ctx.interval（那需要 timer 插件）：直接用 effect 包一个原生定时器，
    // 这正是「注册是可逆副作用」的最小形态。
    app.effect(() => {
      const timer = setInterval(() => {
        ticks.push(ticks.length + 1)
      }, 10)
      return () => clearInterval(timer)
    })
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  const before = ticks.length
  assert.ok(before > 0, '定时回调应当至少触发过一次')
  await impl?.dispose()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(ticks.length, before, '卸载后不应再有回调——effect 的清理函数被执行了')
})
