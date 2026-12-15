import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from 'cordis'
import { Notifier, auditLog } from './seam.ts'

/**
 * C04 的最小断言：isolate 的三个核心行为。
 *
 * 改坏看变红：
 *   把 `root.isolate('notifier')` 删掉 → 第 1 条红（同名服务第二次注册直接抛错）。
 */

test('isolate 划域后同名服务可共存，未隔离的服务自动穿透', () => {
  const root = new Context()
  root.provide('logbook', { label: '全局日志本' })

  const prod = root.extend({})
  const sandbox = root.isolate('notifier')

  new Notifier(prod, '正式短信')
  new Notifier(sandbox, '沙箱假发信')

  assert.equal(prod.get('notifier')?.channel, '正式短信')
  assert.equal(sandbox.get('notifier')?.channel, '沙箱假发信')
  assert.equal(sandbox.get('logbook')?.label, '全局日志本')
})

test('不划域时同名服务第二个注册直接抛错', () => {
  const ctx = new Context()
  new Notifier(ctx, '正式短信')
  assert.throws(
    () => new Notifier(ctx, '撞车的那份'),
    /has been registered/,
  )
})

test('以 Service 实例派发事件时，按 isolate 键过滤监听器', async () => {
  auditLog.length = 0
  const root = new Context()
  const sandbox = root.isolate('notifier')

  const prodNotifier = new Notifier(root, '正式短信')
  const sandboxNotifier = new Notifier(sandbox, '沙箱假发信')

  root.on('notifier/sent', (text) => auditLog.push(`正式:${text}`))
  sandbox.on('notifier/sent', (text) => auditLog.push(`沙箱:${text}`))

  await new Promise((resolve) => setTimeout(resolve, 20))
  prodNotifier.send('hello')
  sandboxNotifier.send('world')

  assert.deepEqual(auditLog, [
    '正式:[正式短信] hello',
    '沙箱:[沙箱假发信] world',
  ])
})
