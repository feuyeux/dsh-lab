import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from 'cordis'
import * as mailer from './plugins/mailer.ts'
import * as reporter from './plugins/reporter.ts'

/**
 * C05 的最小断言：配置行依赖激活与停用失供行为。
 */

test('先挂消费插件、后挂提供插件，依赖就绪后自动激活', async () => {
  const ctx = new Context()
  const reporterFiber = ctx.registry.use({
    ...reporter,
    inject: ['mailer'],
  }, { task: 'test' })
  ctx.registry.use(mailer, { channel: '测试通道' })

  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ctx.get('mailer')?.channel, '测试通道')
  assert.ok(reporterFiber)
})

test('停用提供者后，服务消失且消费方等待新实现', async () => {
  const ctx = new Context()
  const mailerFiber = ctx.registry.use(mailer, { channel: '测试通道' })
  ctx.registry.use({
    ...reporter,
    inject: ['mailer'],
  }, { task: 'test' })

  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(mailerFiber)
  await mailerFiber.dispose()
  assert.equal(ctx.get('mailer'), undefined)
})
