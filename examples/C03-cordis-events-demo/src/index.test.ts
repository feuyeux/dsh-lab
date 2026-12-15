import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from 'cordis'
import { hits } from './seam.ts'

/**
 * C03 的最小断言：五种派发模式各钉一条。
 *
 * 改坏看变红：
 *   把某个监听器里的 `return next()` 删掉 → waterfall 相关的两条红（链断了）。
 */

/** 等一拍让 ctx.use 的插件就位。 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

test('emit：同步派发到所有监听器，不接异常', async () => {
  hits.length = 0
  const ctx = new Context()
  ctx.on('lab/notice', (msg) => hits.push(`A:${msg}`))
  ctx.on('lab/notice', (msg) => hits.push(`B:${msg}`))
  ctx.emit('lab/notice', 'hello')
  assert.deepEqual(hits, ['A:hello', 'B:hello'])
})

test('serial：逐个 await，认领即停', async () => {
  hits.length = 0
  const ctx = new Context()
  ctx.on('lab/claim', (msg) => {
    if (msg === 'for-b') return `handled-by-b:${msg}`
  })
  ctx.on('lab/claim', (msg) => {
    hits.push(`fallback:${msg}`)
    return null
  })
  const result = await ctx.serial('lab/claim', 'for-b')
  assert.equal(result, 'handled-by-b:for-b')
})

test('waterfall：洋葱模型，next() 委托到内层', async () => {
  const ctx = new Context()
  ctx.on('lab/wrap', (_text, next) => `【A】${next()}`)
  ctx.on('lab/wrap', (_text, next) => `【B】${next()}`)
  // waterfall 的完整签名：(事件名, 初始值, 内层函数)——内层以无参形式执行
  const result = ctx.waterfall('lab/wrap', '原始文本', () => '【base】')
  assert.equal(result, '【A】【B】【base】')
})

test('bail：返回非 undefined 即截断', async () => {
  const ctx = new Context()
  ctx.on('lab/claim', (msg) => {
    if (msg === 'stop') return 'blocked'
    return undefined // undefined = 不认领，继续问下一个
  })
  ctx.on('lab/claim', () => 'fallback')
  const blocked = await ctx.bail('lab/claim', 'stop')
  const passed = await ctx.bail('lab/claim', 'pass')
  assert.equal(blocked, 'blocked')
  assert.equal(passed, 'fallback')
})

test('parallel：全部执行，异常聚合成 AggregateError', async () => {
  const ctx = new Context()
  ctx.on('lab/boom', () => {
    throw new Error('boom-a')
  })
  ctx.on('lab/boom', () => {
    throw new Error('boom-b')
  })
  await assert.rejects(
    () => ctx.parallel('lab/boom'),
    (error: AggregateError) => {
      assert.equal(error.errors.length, 2)
      return true
    },
  )
})
