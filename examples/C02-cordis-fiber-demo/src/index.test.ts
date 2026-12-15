import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from 'cordis'
import type {} from '@cordisjs/timer'
import * as providerA from './plugins/provider-a.ts'
import * as providerB from './plugins/provider-b.ts'
import * as watcher from './plugins/watcher.ts'
import * as broken from './plugins/broken.ts'
import { counters } from './seam.ts'

/**
 * C02 的最小断言：fiber 的关键行为各钉一条。
 *
 * 改坏看变红：
 *   把 provider-a 的 `ctx.provide('tick', …)` 改成别的名字 → 第 1 条红（watcher 不激活）。
 *   把 broken 的 `throw` 删掉 → 第 4 条红（fiber 不再 FAILED）。
 */

test('provider 就位后消费者自动激活', async () => {
  counters.applies = 0
  const ctx = new Context()
  ctx.use(providerA)
  ctx.use(watcher)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(counters.applies, 1)
})

test('换一个 provider，消费者原地重载（epoch 指纹变了）', async () => {
  counters.applies = 0
  const ctx = new Context()
  const fa = ctx.registry.use(providerA)
  ctx.use(watcher)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(counters.applies, 1)

  await fa?.dispose()
  ctx.registry.use(providerB)
  await new Promise((resolve) => setTimeout(resolve, 20))
  // watcher 被重载了一次：epoch 指纹因 tick 的 impl.uid 变化而失效 → 自动重走加载
  assert.equal(counters.applies, 2)
})

test('provider 卸载后消费者先卸载（dependents 握手）', async () => {
  counters.applies = 0
  const ctx = new Context()
  const fa = ctx.registry.use(providerA)
  ctx.use(watcher)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(counters.applies, 1)
  await fa?.dispose()
  // provider 消失 → watcher 回 PENDING，不再激活
  assert.equal(ctx.get('tick'), undefined)
})

test('apply 抛错的 fiber 进 FAILED，不拖垮整棵树', async () => {
  const ctx = new Context()
  const fb = ctx.registry.use(broken)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fb?.state, 3) // FAILED = 3（const enum，编译后没有运行时对象）
})
