/**
 * C05 · spec：把配置行变成活的 Fiber 树。
 *
 * 一个故事贯穿三个场景（通知中心）：
 *   - cordis.yml 只读声明一个 group（notifications）：里面包含等待 mailer 的 welcome-task 和禁用的 night-task；
 *   - 运行时在 root 内存树上创建 mailer（不写回 cordis.yml）：
 *     ① 配置树 → Spec → Fiber：disabled 行没有 inner Fiber；配置层 inject 拆出 outer/inner 两层，缺依赖时等待。
 *     ② 只改 config：Spec.update() 就地刷新，innerFiber.uid 不变。
 *     ③ disabled 开关：停用即卸载（DISPOSED），依赖方回退 PENDING；再启用等于重装（apply 计数继续递增）。
 */
import type { Context, Fiber } from 'cordis'
import { Spec } from '@cordisjs/spec'
import type { Include } from '@cordisjs/include'

export const name = 'runner'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, { timeoutMs = 2000, intervalMs = 5, what = '' } = {}) {
  const t0 = Date.now()
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${what}`)
    await sleep(intervalMs)
  }
}

const STATE = ['PENDING', 'LOADING', 'ACTIVE', 'FAILED', 'DISPOSED', 'UNLOADING'] as const
const stateOf = (fiber?: { state: number }) => (fiber ? STATE[fiber.state] : '（无）')

/** Spec 的 outer/inner fiber 是私有字段；本示例把它们当教学探针读状态与 uid。 */
const outerOf = (spec: Spec): Fiber | undefined => (spec as any)._outerFiber
const innerOf = (spec: Spec): Fiber | undefined => (spec as any)._innerFiber

function row(host: Include, id: string): Spec {
  const spec = host.resolve(id)
  if (!spec) throw new Error(`cordis.yml 里没有 id=${id} 的行`)
  return spec
}

export function apply(ctx: Context) {
  void run(ctx)
}

async function run(ctx: Context) {
  const host = ctx[Spec.hostKey] as Include
  await host.settle()
  const welcome = row(host, 'welcome-task')
  const night = row(host, 'night-task')

  console.log('C05 · spec：配置行 → Spec → Fiber（通知中心配置清单）\n')

  // ── 场景①：group / disabled / 配置层 inject ──────────────────────
  console.log('① 配置树加载完成（mailer 尚未上线）：')
  console.log(`   welcome-task  配置禁用=${Boolean(welcome.config.disabled)}  outer=${stateOf(outerOf(welcome))}  inner=${stateOf(innerOf(welcome))}`)
  console.log(`   night-task    配置禁用=${Boolean(night.config.disabled)}   outer=${stateOf(outerOf(night))}  inner=${stateOf(innerOf(night))}`)
  console.log('   说明：disabled 行仍有 Spec，但不建任何 Fiber；写了配置层 inject 的行先用 outer 等依赖')

  console.log('   在 root 内存树上创建 mailer（不改写 cordis.yml）...')
  const mailerFiber = ctx.registry.use(Spec, {
    id: 'mailer',
    name: './src/plugins/mailer.ts',
    config: { channel: '正式通道' },
  }, { getStack: ctx.fiber.options.getStack })
  await mailerFiber
  const mailer = mailerFiber.ctx[Spec.key]!
  await waitFor(() => stateOf(innerOf(welcome)) === 'ACTIVE', { what: 'welcome-task 激活' })
  console.log(`   mailer 上线后：welcome-task outer=${stateOf(outerOf(welcome))} / inner=${stateOf(innerOf(welcome))}\n`)

  // ── 场景②：只改 config，就地刷新不重建 Fiber ────────────────────
  console.log('② 只改 config：就地 patch，Fiber 不重建：')
  const uidBefore = innerOf(mailer)!.uid
  await mailer.update({ ...mailer.config, config: { channel: '备用通道' } })
  await mailer.settle()
  await host.settle()
  const uidUnchanged = uidBefore === innerOf(mailer)!.uid
  console.log(`   mailer innerFiber uid 不变？ ${uidUnchanged}（只重载配置快照，不拆建 Fiber）\n`)

  // ── 场景③：disabled 开关与依赖失供周期 ─────────────────────────
  console.log('③ disabled 开关：停用即卸载，启用等于重装：')
  await mailer.update({ ...mailer.config, disabled: true })
  await mailer.settle()
  await waitFor(
    () => ctx.get('mailer') === undefined && stateOf(outerOf(welcome)) === 'PENDING',
    { what: 'mailer 卸载与 welcome-task outer 回到 PENDING' },
  )
  console.log(`   停用 mailer 后：mailer inner=${stateOf(innerOf(mailer))}（已清空），welcome-task outer=${stateOf(outerOf(welcome))} / inner=${stateOf(innerOf(welcome))}`)

  await mailer.update({ ...mailer.config, disabled: false })
  await waitFor(() => stateOf(innerOf(welcome)) === 'ACTIVE', { what: 'welcome-task 恢复 ACTIVE' })
  console.log(`   启用 mailer 后：mailer=${stateOf(innerOf(mailer))}，welcome-task outer=${stateOf(outerOf(welcome))} / inner=${stateOf(innerOf(welcome))}（apply 重新计数）\n`)

  console.log('演示结束')
  process.exit(0)
}
