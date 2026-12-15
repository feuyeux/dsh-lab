import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from 'cordis'
import * as pricing from './plugins/pricing.ts'
import * as checkout from './plugins/checkout.ts'
import * as heartbeat from './plugins/heartbeat.ts'

/**
 * C06 的最小断言：HMR 的核心承诺——「换实现不换身份」。
 */

test('依赖方 inject 的服务能读到', async () => {
  const ctx = new Context()
  ctx.use(pricing)
  ctx.use(checkout)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ctx.get('pricing')?.rate, '9折')
})

test('无关插件的 Fiber 身份不因热替换而改变', async () => {
  const ctx = new Context()
  const hbFiber = ctx.registry.use(heartbeat)
  ctx.use(pricing)
  ctx.use(checkout)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const hbUid = hbFiber?.uid
  assert.ok(hbUid !== undefined)
  ctx.registry.replace(pricing, {
    name: 'pricing',
    apply(app: Context) {
      app.provide('pricing', { rate: '8折' })
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ctx.get('pricing')?.rate, '8折')
  assert.equal(hbFiber?.uid, hbUid)
})

test('registry.replace 接收 Component（非 Fiber）', async () => {
  const ctx = new Context()
  ctx.use(pricing)
  const hbFiber = ctx.registry.use(heartbeat)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(typeof ctx.registry.replace, 'function')
  assert.ok(hbFiber)
  assert.throws(
    () => ctx.registry.replace(hbFiber as never, () => {}),
    /invalid component/,
  )
})
