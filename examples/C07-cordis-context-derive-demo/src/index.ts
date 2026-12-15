/**
 * runner：由 cordis.yml 的 `runner` 行挂载，负责把可观察证据打出来。
 *
 * 它自己不做装配——四条插件行都在 cordis.yml 里；本文件只：
 * 1) 给 YAML 装配的这棵树拍快照（机器可读标记 `YAML_SNAPSHOT=`，测试直接解析）；
 * 2) 用 `ctx.use` 装配同一份 recipe，拍同样的快照并对比；
 * 3) 逐个演示 intercept / extend / accessor / mixin / effect 逆序回收。
 */
import { Context } from 'cordis'
import type { Fiber } from 'cordis'
import { Spec } from '@cordisjs/spec'
import { assemble, recipe } from './assemblies.ts'
import { createConsumer, mountCounter } from './fixtures.ts'
import { snapshot, type Snapshot } from './snapshot.ts'

export const name = 'runner'
export const inject = ['greeter']

/** 测试用的稳定标记：一行 JSON，不受上面的演示打印影响。 */
const YAML_MARK = 'YAML_SNAPSHOT='
const PROGRAMMATIC_MARK = 'PROGRAMMATIC_SNAPSHOT='

/** 与 cordis.yml 的 runner 行同名的文件，导出 `apply`；apply 同步返回，避免自己等自己。 */
export function apply(ctx: Context) {
  void run(ctx)
}

async function run(ctx: Context) {
  // apply 先返回，runner 自己的 fiber 才 settle；此时 await 整棵树不会把自己等进去
  await ctx[Spec.hostKey]?.settle?.()

  const yamlSnapshot = snapshot(ctx)
  console.log(YAML_MARK + JSON.stringify(yamlSnapshot))

  const programmatic = new Context()
  const fibers = await assemble(programmatic)
  const programmaticSnapshot = snapshot(programmatic)
  console.log(PROGRAMMATIC_MARK + JSON.stringify(programmaticSnapshot))
  console.log('')
  console.log('① 同一份插件，两条装配路径')
  console.log(`   cordis.yml 装配：${recipe.length} 行，greeting = ${yamlSnapshot.greeting}`)
  console.log(`   ctx.use 装配：${fibers.length} 个 fiber，greeting = ${programmaticSnapshot.greeting}`)
  console.log(`   行为快照一致：${same(yamlSnapshot, programmaticSnapshot)}`)

  await demoIntercept(ctx)
  await demoExtend(ctx)
  await demoTicket(ctx)
  await demoMixin()
  await demoDispose(programmatic, fibers)

  console.log('')
  console.log('演示结束')
  // cordis CLI 靠文件 watch 保持进程存活；演示做完主动退出
  process.exit(0)
}

/**
 * ② intercept：派生 context 改写「别的插件看到的值」，卸载后还原。
 *
 * 拦截值不写进服务实例，也不写进根 context；它只存在于 `scope` 的原型链上，
 * `scope.use(...)` 的插件 fiber 继承到它，别的 fiber 读不到。
 */
async function demoIntercept(ctx: Context) {
  const base = ctx.greeter.preview('cordis')
  const seen: string[] = []
  const consumer = createConsumer('demo/consumer', seen)
  //
  const plain = ctx.use(consumer)
  //
  const scope = ctx.intercept('greeter', { salutation: '你好', punctuation: '。' })
  const intercepted = scope.use(consumer)
  // 等两个 fiber 都 settle 后再读观察结果
  await Promise.all([plain, intercepted])
  //
  const whileMounted = ctx.greeter.preview('cordis')
  await intercepted.dispose()
  await plain.dispose()
  const afterUnload = ctx.greeter.preview('cordis')

  console.log('')
  console.log('② intercept：只改写派生 context 上的读者')
  console.log(`   root 读者          = ${base}`)
  console.log(`   scope 内读者       = ${seen[1]}`)
  console.log(`   scope 挂着时 root  = ${whileMounted}`)
  console.log(`   scope 卸载后       = ${afterUnload}`)
  console.log(`   观察顺序           = ${JSON.stringify(seen)}`)
}

/**
 * ③ extend：元数据沿原型链继承，子覆盖同名键，父不受影响。
 */
async function demoExtend(ctx: Context) {
  const parent = ctx.extend({ label: { topic: 'parent', depth: 1 } })
  const child = parent.extend({ label: { topic: 'child', depth: 2 } })
  const grandchild = child.extend({})

  let fromFiber: unknown
  const fiber = child.registry.use((ctx: Context) => {
    fromFiber = ctx.label
  })
  await fiber

  console.log('')
  console.log('③ extend：元数据遮蔽（子覆盖 inherits 的同名键）')
  console.log(`   parent.label      = ${JSON.stringify(parent.label)}`)
  console.log(`   child.label       = ${JSON.stringify(child.label)}`)
  console.log(`   grandchild.label  = ${JSON.stringify(grandchild.label)}（未覆盖，继承 child）`)
  console.log(`   child 上插件读到的 = ${JSON.stringify(fromFiber)}`)
  await fiber.dispose()
}

/**
 * ④ accessor：getter / setter 都在，写回插件闭包。
 */
async function demoTicket(ctx: Context) {
  const before = ctx.ticket
  ctx.ticket = 7
  const after = ctx.ticket
  console.log('')
  console.log('④ accessor：Context 上的 getter / setter')
  console.log(`   ctx.ticket 初值 = ${before}，写入 7 后 = ${after}`)
}

/**
 * ⑤ mixin：把服务的字段与方法并到 Context 上。
 *
 * 在一个新的根 context 上演示：root 没有 fiber，读 `ctx.counter` 不受 inject 检查；
 * mixin 注册的 accessor 随插件 fiber 撤销，卸载后 `ctx.next` 回到 undefined。
 */
async function demoMixin() {
  const root = new Context()
  const fiber = root.registry.use(mountCounter)
  await fiber
  const first = root.next()
  const second = root.next()
  const current = root.value
  await fiber.dispose()
  const removed = (root as any).next

  console.log('')
  console.log('⑤ mixin：把服务方法并到 Context')
  console.log(`   ctx.next() 两次 = ${first} → ${second}，ctx.value = ${current}`)
  console.log(`   插件卸载后 ctx.next = ${removed}`)
  await root.fiber.dispose()
}

/**
 * ⑥ 四种插件形态卸载：同一 fiber 内 effect 逆序，父 fiber 卸载级联子 fiber。
 */
async function demoDispose(ctx: Context, fibers: Fiber[]) {
  const greeter = ctx.get('greeter')!
  const atMount = greeter.journal.length
  for (const fiber of [...fibers].reverse()) {
    await fiber.dispose()
  }
  const cleanup = greeter.journal.slice(atMount)
  console.log('')
  console.log('⑥ 四种插件形态卸载，effect 逆序回收')
  console.log(`   快照之后新增的行（全是 cleanup）：`)
  for (const line of cleanup) console.log(`     ${line}`)
  console.log(`   ctx.get('greeter') = ${ctx.get('greeter')}`)
  await ctx.fiber.dispose()
}

function same(a: Snapshot, b: Snapshot) {
  return JSON.stringify(a) === JSON.stringify(b)
}
