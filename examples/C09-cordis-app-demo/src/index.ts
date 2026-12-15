import type { Context, Fiber } from 'cordis'
import { Spec } from '@cordisjs/spec'
import type { Include } from '@cordisjs/include'
import type {} from '@cordisjs/timer'
import { records } from './plugins/audit.ts'
import { beats, onBeat } from './plugins/heartbeat.ts'
import { results } from './plugins/worker.ts'

/**
 * runner：只做场景驱动，不定义业务。
 *
 * 它 inject `queue`——**它就是一个消费者**：要往队列里放任务、要读任务状态，
 * 这是「要用它完成我的工作」，不是「要知道发生了什么」。
 * C01 篇 §6 的分界在这里落地：inject 服务 = 要能力，ctx.on 事件 = 要事实。
 *
 * 它还 inject `std:timer`：`ctx.timeout()` 是 timer mixin 到 ctx 上的方法，
 * 用它就得声明依赖——「从 ctx 上取的东西都要声明来源」是同一条规则。
 */
export const inject = ['queue', 'std:timer']

/** Spec 的 innerFiber 是私有字段；本示例只把它当教学探针读状态。 */
const innerOf = (spec: Spec): Fiber | undefined => (spec as any)._innerFiber

const STATE = ['PENDING', 'LOADING', 'ACTIVE', 'FAILED', 'DISPOSED', 'UNLOADING', 'UPDATING'] as const
const stateOf = (spec: Spec) => {
  const fiber = innerOf(spec)
  return fiber ? STATE[fiber.state] ?? String(fiber.state) : '（无）'
}

/** 场景①：入队 → worker 处理 → audit 记录。 */
async function scene1(ctx: Context): Promise<void> {
  console.log('\n=== S1 入队即处理：worker 与 audit 各自订阅同一件事 ===')
  const task = ctx.queue.enqueue('hello')
  // emit 是同步的：enqueue 返回时 worker 已经处理完了。
  console.log(`入队：id=${task.id}`)
  console.log(`处理后：state=${ctx.queue.get(task.id)?.state} result=${ctx.queue.get(task.id)?.result}`)
  console.log(`audit 记录：${records.join(' | ')}`)
}

/** 场景②：任务失败也被记下来，事件不吞异常。 */
async function scene2(ctx: Context): Promise<void> {
  console.log('\n=== S2 失败路径：worker 抛错不影响 provider ===')
  const before = results.length
  ctx.queue.enqueue('fail:数据库连不上')
  const last = results[results.length - 1]
  console.log(`处理后：state=${last?.state} result=${last?.result}`)
  ctx.queue.enqueue('再来一条')
  console.log(`队列仍然可用：已完成 ${results.length - before} 条，其中失败 ${results.filter((r) => r.state === 'failed').length} 条`)
}

/** 场景③要观察的心跳次数：按次数等，不按墙钟等，输出才对所有机器可比。 */
const SCENE_BEATS = 3

/** 有界等待：等到「本次场景开始后」累计 count 次心跳，超时抛错，绝不无限挂起。 */
function waitBeats(count: number, timeoutMs = 5000): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const start = beats.length
    const timer = setTimeout(() => {
      off()
      reject(new Error(`等待心跳超时：${timeoutMs}ms 内没有累计 ${count} 次`))
    }, timeoutMs)
    const off = onBeat((total) => {
      if (total - start < count) return
      clearTimeout(timer)
      off()
      resolve(total - start)
    })
  })
}

/** 场景③：定时器随插件卸载一起回收。 */
async function scene3(ctx: Context): Promise<void> {
  console.log('\n=== S3 定时器是可逆副作用：卸载后不再跳 ===')
  const start = beats.length
  const before = await waitBeats(SCENE_BEATS)
  console.log(`卸载前心跳次数：${before}（本场景开始后累计）`)

  const host = ctx[Spec.hostKey] as Include
  const heartbeat = host.resolve('heartbeat')
  if (!heartbeat) {
    console.log('找不到 heartbeat 行')
    return
  }
  await heartbeat.update({ ...heartbeat.config, disabled: true })
  await host.settle()
  const atDispose = beats.length - start
  await ctx.timeout(90)
  console.log(`卸载后心跳次数：${atDispose} → ${beats.length - start}（再等 90ms 没有增加 = 定时器已回收）`)
  console.log(`心跳是否停止：${beats.length - start === atDispose}`)
}

/** 场景④：读整棵树的最终状态，验证 effect 全部就位。 */
async function scene4(ctx: Context): Promise<void> {
  console.log('\n=== S4 树的最终状态：清单六个行各就各位 ===')
  const host = ctx[Spec.hostKey] as Include
  // 只列 cordis.yml 里的六个行；CLI 自己的 bootstrap include 行不在这个清单里。
  for (const id of ['timer', 'queue', 'worker', 'audit', 'heartbeat', 'runner']) {
    const spec = host.resolve(id)
    if (!spec) continue
    console.log(`  ${id.padEnd(12)} state=${stateOf(spec)}`)
  }
  console.log(`任务表：${ctx.queue.list().length} 条（worker 已处理 ${results.length} 条）`)
  console.log(`审计记录：${records.length} 条`)
  console.log('演示结束')
}

export async function apply(ctx: Context): Promise<void> {
  // apply 必须同步返回：让它自己的 fiber 先就位，否则下面 await 整棵树时把自己也等进去。
  void run(ctx)
}

async function run(ctx: Context): Promise<void> {
  await (ctx[Spec.hostKey] as Include).settle()

  await scene1(ctx)
  await scene2(ctx)
  await scene3(ctx)
  await scene4(ctx)

  // cordis CLI 靠文件 watch 保持进程存活，演示做完要主动退出。
  process.exit(0)
}
