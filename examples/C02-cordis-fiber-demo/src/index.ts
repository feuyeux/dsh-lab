/**
 * Fiber 的一生：六态状态机、可逆 effect、timer 作为 effect。
 *
 * runner：由 cordis.yml 的 runner 行挂载。前五行的插件改成程序化 `ctx.use()`，
 * 直接拿到 Fiber 句柄观察状态；timer 仍由 yml 行提供（它证明「声明式装配」也能和
 * 程序化装配混用）。
 */
import type { Context, Fiber } from 'cordis'
import type {} from '@cordisjs/timer'
import { counters, order, fired } from './seam.ts'
import * as slow from './plugins/slow.ts'
import * as watcher from './plugins/watcher.ts'
import * as providerA from './plugins/provider-a.ts'
import * as providerB from './plugins/provider-b.ts'
import * as noisy from './plugins/noisy.ts'
import * as alarms from './plugins/alarms.ts'
import * as broken from './plugins/broken.ts'

export const name = 'runner'
export const inject = ['std:timer']

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 有界轮询：等谓词成立再继续，超时抛错——替代定长 sleep 的状态探针，消除碰运气的时序。 */
async function waitFor(predicate: () => boolean, { timeoutMs = 2000, intervalMs = 5, what = '' } = {}) {
  const t0 = Date.now()
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${what}`)
    await sleep(intervalMs)
  }
}

/** FiberState 是 const enum，运行时拿不到名字，这里按源码顺序自建映射。 */
const STATE = ['PENDING', 'LOADING', 'ACTIVE', 'FAILED', 'DISPOSED', 'UNLOADING', 'UPDATING'] as const
const stateOf = (fiber?: Fiber) => (fiber ? STATE[fiber.state] : '（无）')

declare module 'cordis' {
  interface Context {
    tick: { n: number }
  }
  interface Events {
    'lab/ping'(): void
  }
}

export function apply(ctx: Context) {
  // apply 同步返回：runner 自己的 fiber 先 settle，run() 再开始挂插件
  void run(ctx)
}

async function run(ctx: Context) {
  console.log('① 六态：PENDING → LOADING → ACTIVE → UNLOADING → DISPOSED')
  const slowFiber = ctx.use(slow)
  // fiber 已创建，apply 还在 sleep：正好落在 LOADING（轮询等状态到位，不定长等待）
  await waitFor(() => stateOf(slowFiber) === 'LOADING', { what: 'slow 进入 LOADING' })
  console.log('   启用后立刻：', stateOf(slowFiber))
  await slowFiber
  console.log('   await 之后：', stateOf(slowFiber))
  const disposing = slowFiber.dispose()
  console.log('   dispose() 刚返回：', stateOf(slowFiber))
  await disposing
  console.log(`   清理完成： ${stateOf(slowFiber)}\n`)

  console.log('② 依赖的服务缺席：PENDING 不是错误，是等待')
  const watcherFiber = ctx.use(watcher)
  await waitFor(() => stateOf(watcherFiber) === 'PENDING', { what: 'watcher 停在 PENDING' })
  console.log('   没有 provider：', stateOf(watcherFiber), '，apply 次数 =', counters.applies)
  const a = ctx.use(providerA)
  await a
  await waitFor(() => stateOf(watcherFiber) === 'ACTIVE', { what: 'watcher 激活' })
  console.log('   provider-a 上线：', stateOf(watcherFiber))
  await a.dispose()
  await waitFor(() => stateOf(watcherFiber) === 'PENDING', { what: 'watcher 回到 PENDING' })
  console.log('   provider-a 卸载：', stateOf(watcherFiber), '（回到等待，而非销毁）')
  const b = ctx.use(providerB)
  await b
  await waitFor(() => stateOf(watcherFiber) === 'ACTIVE', { what: 'watcher 换实现后复活' })
  console.log(`   provider-b 上线： ${stateOf(watcherFiber)}，apply 次数 = ${counters.applies}\n`)

  console.log('③ 可逆 effect：同步清理按注册逆序完成，监听器随 fiber 消失')
  const noisyFiber = ctx.use(noisy)
  await noisyFiber
  ctx.emit('lab/ping')
  await noisyFiber.dispose()
  ctx.emit('lab/ping')   // 监听器已随 fiber 回收：这次 emit 什么也不发生
  console.log(`   顺序： ${order.join(' → ')}\n`)

  console.log('④ timer 也是 effect：fiber 销毁，未触发的定时器一起取消')
  const alarmsFiber = ctx.use(alarms)
  await alarmsFiber
  await sleep(60)
  await alarmsFiber.dispose()
  await sleep(220)
  console.log(`   60ms 时卸载 fiber，最终触发： ${fired.join('、') || '（无）'}\n`)

  console.log('⑤ apply 抛错：FAILED，且仍然可以 dispose')
  const brokenFiber = ctx.use(broken)
  void brokenFiber.then(undefined, () => {})
  await waitFor(() => stateOf(brokenFiber) === 'FAILED', { what: 'broken 进入 FAILED' })
  console.log('   状态：', stateOf(brokenFiber))
  await brokenFiber.dispose()
  console.log('   dispose 后：', stateOf(brokenFiber))

  await b.dispose()
  console.log('演示结束')
  // cordis CLI 靠文件 watch 保持进程存活；演示做完主动退出
  process.exit(0)
}
