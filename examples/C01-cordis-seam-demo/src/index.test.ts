import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from 'cordis'
import * as providerEn from './provider-en.ts'
import * as consumer from './consumer.ts'
import * as audit from './audit.ts'

/**
 * C01 的最小断言：seam 的四个角色各钉一条。
 *
 * 改坏看变红：
 *   把 provider-en 的 `super(ctx, 'greeter')` 改成别的名字 → 第 1 条红（找不到服务）。
 *   把 provider-en 的 `emit('greeter/greet', …)` 删掉 → 第 3 条红（事件没收到）。
 */

test('构造即注册：provider 挂载后 ctx.greeter 可用', async () => {
  const ctx = new Context()
  ctx.use(providerEn)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ctx.get('greeter')?.greet('world'), 'Hello, world!')
})

test('消费者 inject 后能读到服务', async () => {
  const ctx = new Context()
  ctx.use(providerEn)
  ctx.use(consumer)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(typeof ctx.get('greeter'), 'object')
})

test('greet 动作广播事件，audit 能收到', async () => {
  const received: string[] = []
  const ctx = new Context()
  ctx.use(providerEn)
  ctx.use(audit)
  ctx.on('greeter/greet', ({ text }) => {
    received.push(text)
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  ctx.get('greeter')?.greet('test')
  assert.equal(received.length, 1)
  assert.equal(received[0], 'Hello, test!')
})

test('卸载 provider 后服务消失', async () => {
  const ctx = new Context()
  const fiber = ctx.registry.use(providerEn)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(ctx.get('greeter'))
  await fiber?.dispose()
  assert.equal(ctx.get('greeter'), undefined)
})
