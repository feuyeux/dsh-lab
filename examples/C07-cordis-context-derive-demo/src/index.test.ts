/**
 * `pnpm test` 的六组断言，与 README 的六节一一对应。
 *
 * 第 1 组是唯一走**真 CLI** 的路径：spawn `node node_modules/cordis/bin.js`，
 * 让它读 cordis.yml 装配，再从 stdout 里取 `YAML_SNAPSHOT=` 那一行。
 * 其余四组在进程内用 `new Context()` + `ctx.use` 复现，便于断言中间态。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import { assemble } from './assemblies.ts'
import { createConsumer, createInjectedConsumer, mountCounter } from './fixtures.ts'
import { snapshot } from './snapshot.ts'
import GreeterPlugin from './plugins/greeter.ts'
import { apply as ticketPlugin } from './plugins/ticket.ts'

const exec = promisify(execFile)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const YAML_MARK = 'YAML_SNAPSHOT='

/** 跑一次真实的 cordis.yml 装配（CLI 自己会退出），取出机器可读快照。 */
async function runYamlAssembly() {
  const env = { ...process.env }
  // 别让 node:test 的上下文泄漏给子进程
  delete env.NODE_TEST_CONTEXT
  const { stdout } = await exec(process.execPath, ['node_modules/cordis/bin.js'], {
    cwd: ROOT,
    env,
    timeout: 30_000,
  })
  const line = stdout.split(/\r?\n/).find(line => line.startsWith(YAML_MARK))
  assert.ok(line, `cordis CLI 没有打印 ${YAML_MARK} 标记：\n${stdout}`)
  return JSON.parse(line.slice(YAML_MARK.length))
}

test('① 同一份插件：ctx.use 装配与 cordis.yml 装配行为一致', async () => {
  const programmatic = new Context()
  await assemble(programmatic)
  const expected = snapshot(programmatic)
  const yaml = await runYamlAssembly()

  // 返回值、事件顺序、accessor 三个面都逐项相等
  assert.deepEqual(yaml, expected)

  // 装配确实覆盖了四种形态，而不是只挂了一个壳
  for (const marker of ['mount:class', 'mount:object', 'mount:function', 'mount:nested']) {
    assert.ok(yaml.journal.includes(marker), `YAML 装配缺少 ${marker}`)
  }
  assert.equal(yaml.greeting, 'Hello, cordis!')
  assert.equal(yaml.ticket, 0)

  await programmatic.fiber.dispose()
})

test('② intercept 改写别的插件看到的值，卸载后还原', async () => {
  const root = new Context()
  const greeterFiber = root.registry.use(GreeterPlugin)
  await greeterFiber

  const seen: string[] = []
  const consumer = createConsumer('consumer', seen)
  const injected = createInjectedConsumer(seen)

  // 根读者：默认值
  const baseFiber = root.registry.use(consumer)
  await baseFiber
  const baseInjected = root.registry.use(injected)
  await baseInjected

  // 两个互不干扰的派生 context
  const hola = root.intercept('greeter', { salutation: 'Hola', punctuation: '!!' })
  const holaFiber = hola.registry.use(consumer)
  await holaFiber
  const holaInjected = hola.registry.use(injected)
  await holaInjected
  const salut = root.intercept('greeter', { salutation: 'Salut', punctuation: '?' })
  const salutFiber = salut.registry.use(consumer)
  await salutFiber
  // 同一链上叠两层拦截：内层覆盖外层
  const nested = root.intercept('greeter', { salutation: 'Outer' }).intercept('greeter', { salutation: 'Inner' })
  const nestedFiber = nested.registry.use(consumer)
  await nestedFiber

  assert.deepEqual(seen, [
    'Hello, cordis!',
    'Hey, cordis!', // fiber.inject 的最低优先级
    'Hola, cordis!!', // 拦截覆盖默认值
    'Hola, cordis!!', // 拦截也压过 fiber.inject
    'Salut, cordis?',
    'Inner, cordis!', // 内层 intercept 赢
  ])

  // 拦截不写回根 context
  assert.equal(root.greeter.preview('cordis'), 'Hello, cordis!')

  // 卸载派生 context 上唯一的 fiber 之后：新读者回到默认值
  await holaFiber.dispose()
  await holaInjected.dispose()
  await salutFiber.dispose()
  await nestedFiber.dispose()
  const after = root.registry.use(consumer)
  await after
  assert.equal(seen.at(-1), 'Hello, cordis!')
  assert.equal(root.greeter.preview('cordis'), 'Hello, cordis!')

  await baseFiber.dispose()
  await baseInjected.dispose()
  await after.dispose()
  await root.fiber.dispose()
})

test('③ ctx.extend 的元数据遮蔽：子覆盖父，父不受影响', async () => {
  const root = new Context()
  const parent = root.extend({ label: { topic: 'parent', depth: 1 } })
  const child = parent.extend({ label: { topic: 'child', depth: 2 } })
  const grandchild = child.extend({})

  assert.deepEqual(parent.label, { topic: 'parent', depth: 1 })
  assert.deepEqual(child.label, { topic: 'child', depth: 2 })
  // 没有覆盖的孙 context 沿原型链继承 child
  assert.deepEqual(grandchild.label, { topic: 'child', depth: 2 })
  // 根没有这层元数据
  assert.equal((root as any).label, undefined)

  // 挂在 child 上的插件读到的也是 child 的那份
  let fromFiber: unknown
  const fiber = child.registry.use((ctx: Context) => {
    fromFiber = ctx.label
  })
  await fiber
  assert.deepEqual(fromFiber, { topic: 'child', depth: 2 })

  // 遮蔽是「自有属性盖住原型」：删掉自己的，暴露继承值
  assert.equal(Object.hasOwn(child, 'label'), true)
  delete (child as any).label
  assert.deepEqual(child.label, { topic: 'parent', depth: 1 })
  // 父始终没被动过
  assert.deepEqual(parent.label, { topic: 'parent', depth: 1 })

  await fiber.dispose()
  await root.fiber.dispose()
})

test('④ accessor 提供 getter / setter，并随插件 fiber 撤销', async () => {
  const root = new Context()
  const greeterFiber = root.registry.use(GreeterPlugin)
  await greeterFiber
  const fiber = root.registry.use(ticketPlugin, { start: 3 })
  await fiber

  assert.equal(root.ticket, 3)
  root.ticket = 9
  assert.equal(root.ticket, 9)

  // accessor 是 effect：fiber 撤销后属性从 reflect.props 里消失
  await fiber.dispose()
  assert.equal((root as any).ticket, undefined)

  // 值存在插件闭包里：换一个 fiber 挂同一个插件，从自己的 start 重新开始
  const second = root.registry.use(ticketPlugin, { start: 100 })
  await second
  assert.equal(root.ticket, 100)
  await second.dispose()
  assert.equal((root as any).ticket, undefined)

  await root.fiber.dispose()
})

test('⑤ mixin 把服务方法并到 Context，卸载后消失', async () => {
  const root = new Context()
  const fiber = root.registry.use(mountCounter)
  await fiber

  assert.equal(root.next(), 1)
  assert.equal(root.next(), 2)
  assert.equal(root.value, 2)

  await fiber.dispose()
  assert.equal((root as any).next, undefined)
  assert.equal((root as any).value, undefined)

  await root.fiber.dispose()
})

test('⑥ 四种插件形态都能卸载，同一 fiber 的 effect 逆序回收', async () => {
  const root = new Context()
  const fibers = await assemble(root)
  assert.equal(fibers.length, 4)
  const greeter = root.get('greeter')
  assert.ok(greeter, 'greeter 应已提供')

  const atMount = greeter.journal.length
  assert.deepEqual(
    greeter.journal.filter(line => line.startsWith('mount:')),
    ['mount:class', 'mount:object', 'mount:function', 'mount:nested', 'mount:nested/echo', 'mount:nested/count'],
  )

  // 倒序卸载，父 fiber 的 effect、子 fiber 的级联都可见
  for (const fiber of [...fibers].reverse()) {
    await fiber.dispose()
  }

  const cleanup = greeter.journal.slice(atMount)
  assert.deepEqual(cleanup, [
    'cleanup:nested:1',
    'cleanup:nested/count',
    'cleanup:nested/echo',
    'cleanup:function:2',
    'cleanup:function:1',
    'cleanup:object:2',
    'cleanup:object:1',
    'cleanup:class:2',
    'cleanup:class:1',
  ])

  // 同一 fiber 的两个 effect 必然是 LIFO：2 在 1 之前
  for (const form of ['class', 'object', 'function']) {
    assert.ok(
      cleanup.indexOf(`cleanup:${form}:2`) < cleanup.indexOf(`cleanup:${form}:1`),
      `${form} 的 effect 没有逆序回收`,
    )
  }

  // 四种形态的 provision / accessor 都随 fiber 消失
  assert.equal(root.get('greeter'), undefined)
  assert.equal((root as any).ticket, undefined)

  await root.fiber.dispose()
})
