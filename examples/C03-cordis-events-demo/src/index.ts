/**
 * 事件系统的五种派发模式：emit / parallel / serial / bail / waterfall。
 * 外加两条规则：监听器即 effect（随 fiber 回收）、internal/dispatch 是全量观测入口。
 *
 * runner：由 cordis.yml 的 runner 行挂载，代码里没有一处 ctx.use / ctx.plugin；
 * listener 插件在 cordis.yml 里声明（初始禁用），④ 里经行句柄启用与卸载。
 */
import type { Context } from 'cordis'
import { Spec } from '@cordisjs/spec'
import type { Include } from '@cordisjs/include'
import { hits } from './seam.ts'

export const name = 'runner'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))


// yml 的行由 @cordisjs/include 变成 Spec；按 id 取声明，运行时开关走 spec.update()
function row(ctx: Context, id: string) {
  const host = ctx[Spec.hostKey] as Include | undefined
  const spec = host?.resolve(id)
  if (!spec) throw new Error(`cordis.yml 里没有 id=${id} 的行`)
  return spec
}

export function apply(ctx: Context) {
  // apply 同步返回：runner 自己的 fiber 先 settle，run() 再等整棵树，避免互相等待
  void run(ctx)
}

async function run(ctx: Context) {
  await ctx[Spec.hostKey]?.settle?.()

  console.log('① emit 与 parallel：同步广播 vs 并发上报')
  ctx.on('lab/notice', (msg) => console.log('   [监听器 1] 收到', msg))
  ctx.on('lab/notice', (msg) => console.log('   [监听器 2] 收到', msg))
  ctx.emit('lab/notice', 'hello')

  ctx.on('lab/report', async (msg) => {
    await sleep(20)
    console.log('   [上报 A] 完成', msg)
  })
  ctx.on('lab/report', async () => {
    await sleep(10)
    throw new Error('上报 B 失败')
  })
  try {
    await ctx.parallel('lab/report', 'metrics')
  } catch (error) {
    const agg = error as AggregateError
    console.log('   parallel 抛 AggregateError：', agg.message, '，错误数 =', agg.errors.length)
  }
  // 
  ctx.on('lab/boom', () => {
    throw new Error('监听器抛错')
  })
  try {
    ctx.emit('lab/boom')
  } catch (error) {
    console.log(`   emit 不接异常，直接穿透： ${(error as Error).message}\n`)
  }

  console.log('② bail 与 serial：首个「非空」返回值即认领，0 也算非空')
  const asked: string[] = []
  ctx.on('lab/claim', () => {
    asked.push('A(undefined)')
    return undefined
  })
  ctx.on('lab/claim', () => {
    asked.push('B(null)')
    return null
  })
  ctx.on('lab/claim', () => {
    asked.push('C(false)')
    return false
  })
  ctx.on('lab/claim', () => {
    asked.push('D(返回 0)')
    return 0
  })
  ctx.on('lab/claim', () => {
    asked.push('E(不会被问到)')
    return 'E'
  })
  const answer = ctx.bail('lab/claim', '谁来处理？')
  // rc.15 起 bail 停在第一个非 nullish 结果上：false / 0 也算，所以停在这里。
  console.log(`   bail 结果： ${String(answer)}（非 nullish，所以停在这里）`)
  console.log('   被问到的监听器：', asked.join(' → '))
  // 
  ctx.on('lab/claim-async', async () => {
    await sleep(5)
    return null
  })
  ctx.on('lab/claim-async', async () => {
    await sleep(5)
    return '异步认领者'
  })
  ctx.on('lab/claim-async', async () => {
    throw new Error('不会被执行')
  })
  const asyncAnswer = await ctx.serial('lab/claim-async', '谁来处理？')
  console.log(`   serial 结果： ${asyncAnswer}（逐个 await，认领即停）\n`)

  console.log('③ waterfall：洋葱模型，next() 委托，不调 next 即否决')
  ctx.on('lab/wrap', (_text, next) => `【A】${next()}`)
  ctx.on('lab/wrap', (_text, next) => `【B】${next()}`)
  // inner 以无参形式执行：拿不到 '原始文本'，只能自带默认值
  console.log('   全链委托：', ctx.waterfall('lab/wrap', '原始文本', () => '【base】'))
  // 
  ctx.on('lab/gate', (_text, next) => `【外层】${next()}`)
  ctx.on('lab/gate', () => '【接管】')   // 不调 next：下游与 inner 全部跳过
  console.log('   中途否决：', ctx.waterfall('lab/gate', 'x', () => '【base】'))
  // 
  ctx.on('lab/double', (_text, next) => {
    next()
    return next()
  })
  try {
    ctx.waterfall('lab/double', 'x', () => 'base')
  } catch (error) {
    console.log(`   重复调 next： ${(error as Error).message}\n`)
  }

  console.log('④ 监听器即 effect：prepend 定顺序，once 只响一次，随 fiber 回收')
  const off = ctx.on('lab/ping', () => hits.push('手动'))
  // listener 插件在 cordis.yml 里声明为 disabled: true，这里启用它
  const listener = row(ctx, 'listener')
  await listener.update({ ...listener.config, disabled: false })
  await ctx[Spec.hostKey]?.settle?.()
  ctx.emit('lab/ping')
  ctx.emit('lab/ping')
  off()                        // on() 返回注销函数，手动监听随调随摘
  await listener.update({ ...listener.config, disabled: true })
  ctx.emit('lab/ping')         // fiber 已卸载：这次 emit 什么也不发生
  console.log(`   命中顺序： ${hits.join(' → ')}\n`)

  console.log('⑤ internal/dispatch：全量事件流的观测入口')
  const trail: string[] = []
  ctx.on('internal/dispatch', (mode, name) => {
    trail.push(`${mode}:${String(name)}`)
  })
  ctx.emit('lab/quiet')
  ctx.waterfall('lab/wrap', 't', () => 'base')
  await ctx.serial('lab/claim-async', 'q')
  ctx.bail('lab/claim', 'q')
  // internal/ 不上报：不是断言，实发一个 internal/ 事件看观测条数变不变
  const before = trail.length
  ctx.emit('internal/lab-self-test')
  console.log('   观测到：', trail.join(' '))
  console.log(`   再 emit('internal/lab-self-test') 后观测条数 ${before} → ${trail.length}（internal/ 不上报，避免递归观测自身）`)

  console.log('演示结束')
  // cordis CLI 靠文件 watch 保持进程存活；演示做完主动退出
  process.exit(0)
}