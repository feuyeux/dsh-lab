/**
 * runner：场景驱动插件，由 cordis.yml 的 runner 行挂载。
 * 这里没有一处 ctx.use / ctx.plugin——插件全部在 cordis.yml 里声明，
 * 本插件只通过 loader 的行句柄做运行时开关（disabled 翻转、dispose）。
 */
import type { Context } from 'cordis'
import { Spec } from '@cordisjs/spec'
import type { Include } from '@cordisjs/include'

export const name = 'runner'

// yml 的行由 @cordisjs/include 变成 Spec；运行时开关走 spec.update()。
function row(ctx: Context, id: string) {
  const host = ctx[Spec.hostKey] as Include | undefined
  const spec = host?.resolve(id)
  if (!spec) throw new Error(`cordis.yml 里没有 id=${id} 的行`)
  return spec
}

/** 服务的可用性就是 consumer 是否还活着的最直接证据。 */
function consumerState(ctx: Context): string {
  return ctx.get('greeter') === undefined ? 'UNLOADED' : 'ACTIVE'
}

export function apply(ctx: Context) {
  // apply 同步返回：runner 自己的 fiber 先 settle，run() 再等整棵树，避免互相等待
  void run(ctx)
}

async function run(ctx: Context) {
  const include = ctx[Spec.hostKey] as Include
  await include.settle()

  console.log('\n① 启动即在位：provider-en 由 cordis.yml 声明，consumer 已自动激活')
  console.log(`   consumer 状态 = ${consumerState(ctx)}\n`)

  console.log('② 没声明 inject 的插件直接读 ctx.greeter（本 runner 没有 inject greeter）')
  try {
    ;(ctx as any).greeter
  } catch (error) {
    console.log('   结果：' + (error as Error).message + '\n')
  }

  console.log('③ 换一个调用方（root 侧 ctx.get 直接调用服务）：事件照样广播')
  ctx.get('greeter')!.greet('root')
  console.log('')

  console.log('④ 禁用 provider-en 行：spec.update({ disabled: true })')
  const providerEn = row(ctx, 'provider-en')
  await providerEn.update({ ...providerEn.config, disabled: true })
  await include.settle()
  console.log(`   consumer 状态 = ${consumerState(ctx)}`)
  console.log('   结果：provider 卸载时先卸载依赖它的 consumer，再注销服务；audit 不受影响')
  console.log('   ctx.get("greeter") =', ctx.get('greeter'), '\n')

  console.log('⑤ 启用 provider-pirate 行（yml 里声明为 disabled: true）：consumer 的代码一行没改')
  const providerPirate = row(ctx, 'provider-pirate')
  await providerPirate.update({ ...providerPirate.config, disabled: false })
  await include.settle()
  console.log(`   consumer 状态 = ${consumerState(ctx)}`)
  console.log('   结果：同一条 seam 换了实现，服务型与事件型 consumer 都被重新触发\n')

  await providerPirate.update({ ...providerPirate.config, disabled: true })
  console.log('演示结束')
  // cordis CLI 靠文件 watch 保持进程存活；演示做完主动退出
  process.exit(0)
}