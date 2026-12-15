/**
 * C04 · isolate：同一个服务名，在不同上下文里指向不同的「插座（symbol 键）」。
 *
 *   服务名 ──查本 ctx 的 isolate 表──▶ symbol 键 ──查 root 的 store──▶ 服务实现
 *
 * 一个故事贯穿三个场景：正式区（root）vs 测试沙箱（sandbox）
 *   - notifier（通知服务）被隔离：正式区走「正式短信」，沙箱走「沙箱假发信」
 *   - logbook（日志本服务）未隔离：两边共用同一个「全局日志本」
 *
 *   ① 共存与查重：不换插座直接再 provide 会撞车报错；isolate 换了插座就能两份共存。
 *   ② 穿透与停摆：没写进 isolate 的 logbook 自动穿透到 root；运行时把它划进空插座就停摆（PENDING），拿掉就复活（ACTIVE）。
 *   ③ 同域与边界：同一个名字 + 同一个 label（notifier: sandbox）才算同域——事件互不串台，下线沙箱不影响正式区。
 */
import { Context } from 'cordis'
import { Spec } from '@cordisjs/spec'
import type { Include } from '@cordisjs/include'
import { auditLog } from './seam.ts'

export const name = 'runner'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 有界轮询：等状态成立再继续，超时抛错。 */
async function waitFor(predicate: () => boolean, { timeoutMs = 2000, intervalMs = 5, what = '' } = {}) {
  const t0 = Date.now()
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${what}`)
    await sleep(intervalMs)
  }
}

const STATE = ['PENDING', 'LOADING', 'ACTIVE', 'FAILED', 'DISPOSED', 'UNLOADING'] as const
const stateOf = (fiber?: { state: number }) => (fiber ? STATE[fiber.state] : '（无）')

function row(ctx: Context, id: string): Spec {
  const host = ctx[Spec.hostKey] as Include | undefined
  const spec = host?.resolve(id)
  if (!spec) throw new Error(`cordis.yml 里没有 id=${id} 的行`)
  return spec
}

/** Spec 的 innerFiber 是私有字段；本示例只把它当教学探针读状态。 */
function innerOf(spec: Spec): { state: number } | undefined {
  return (spec as any)._innerFiber
}

function keyOf(ctx: Context, service: string): symbol | undefined {
  return (ctx[Context.isolate] as Record<string, symbol | undefined>)[service]
}

function channelOf(ctx: Context): string {
  return ctx.get('notifier')?.channel ?? '(未注册)'
}

function collectAudit(action: () => void): string {
  const start = auditLog.length
  action()
  const hits = auditLog.slice(start)
  return hits.length > 0 ? hits.join(', ') : '(无人收到)'
}

export function apply(ctx: Context) {
  void run(ctx)
}

async function run(ctx: Context) {
  const include = ctx[Spec.hostKey] as Include
  await include.settle()

  const rootCtx = ctx
  const sandboxNotifier = row(ctx, 'sandbox-notifier')
  const sandboxAudit = row(ctx, 'sandbox-audit')
  const sandboxWorker = row(ctx, 'sandbox-worker')
  const sandboxCtx = sandboxNotifier.ctx

  console.log('C04 · isolate：正式区（root）与测试沙箱（sandbox）\n')

  // ── 场景①：共存与查重 ──────────────────────────────────────────
  console.log('① 同名服务，不隔离会撞车，隔离后可共存：')
  try {
    rootCtx.provide('notifier', {
      channel: '撞车的那份',
      send: (msg: string) => msg,
    } as never)
  } catch (error) {
    console.log(`   不隔离再注册：${(error as Error).message}`)
  }
  console.log(`   隔离后各自独立：root=${channelOf(rootCtx)} / sandbox=${channelOf(sandboxCtx)}`)
  console.log('   结论：store 按「插座（symbol 键）」查重，不按服务名查重；换了插座就能两份同时活着\n')

  // ── 场景②：穿透与生命周期 ────────────────────────────────────────
  console.log('② 没写进 isolate 的服务自动穿透；划进空插座则停摆：')
  const logbookInherited = keyOf(sandboxWorker.ctx, 'logbook') === keyOf(rootCtx, 'logbook')
  console.log(`   sandbox-worker 只隔离了 notifier，logbook 键与 root 相同？ ${logbookInherited}（启动时已拿到全局日志本）`)

  console.log('   运行时把 logbook 也划进 sandbox（指向没人 provide 的新插座）...')
  await sandboxWorker.update({ ...sandboxWorker.config, isolate: { notifier: 'sandbox', logbook: 'sandbox' } })
  await waitFor(() => stateOf(innerOf(sandboxWorker)) === 'PENDING', { what: 'sandbox-worker 停摆（PENDING）' })
  console.log(`   划进空插座后：sandbox-worker = ${stateOf(innerOf(sandboxWorker))}（缺 logbook 停摆）`)

  console.log('   把 logbook 从 isolate 拿掉（指回 root 的全局日志本）...')
  await sandboxWorker.update({ ...sandboxWorker.config, isolate: { notifier: 'sandbox' } })
  await waitFor(() => stateOf(innerOf(sandboxWorker)) === 'ACTIVE', { what: 'sandbox-worker 复活（ACTIVE）' })
  console.log(`   拿掉隔离后：sandbox-worker = ${stateOf(innerOf(sandboxWorker))}（重新激活，见上一行日志）`)
  console.log('   结论：隔离逐名字生效——写了才换插座，没写沿原型链共用父级\n')

  // ── 场景③：同 label 才同域（事件过滤与卸载边界）──────────────────
  console.log('③ 同名字 + 同 label 才算同一个域（事件与卸载都不串台）：')
  const sameKey = keyOf(sandboxNotifier.ctx, 'notifier') === keyOf(sandboxAudit.ctx, 'notifier')
  console.log(`   sandbox-notifier 与 sandbox-audit 共用 sandbox 标签，notifier 键相同？ ${sameKey}`)
  console.log(`   正式区发通知    -> ${collectAudit(() => rootCtx.get('notifier')!.send('验证码 1234'))}`)
  console.log(`   沙箱区发通知    -> ${collectAudit(() => sandboxCtx.get('notifier')!.send('验证码 1234'))}`)

  await sandboxNotifier.update({ ...sandboxNotifier.config, disabled: true })
  await include.settle()
  console.log(`   停用沙箱通知后  -> sandbox=${channelOf(sandboxCtx)} / root=${channelOf(rootCtx)}`)
  console.log('   结论：以 Service 派发的事件与卸载影响，都精确限定在同一个键的成员内\n')

  console.log('演示结束')
  process.exit(0)
}
