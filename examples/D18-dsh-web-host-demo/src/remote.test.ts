/**
 * remote.test.ts —— typert 两侧的回归测试。
 *
 * 钉死四件事：
 *   1. 描述符进 `ctx.typert.local`，Gateway 的 strict 派发找得到它；
 *   2. Client 树 `$mount()` 之后，`ctx.remote.echoRemote.echo()` 真的打到宿主服务；
 *   3. 参数不合 codec / 字段不合 wire 名单时，走 Gateway 自己的失败码（不是静默降级）；
 *   4. 摘掉 strict 描述符之后**不会**回退到 SRC 派发（`hasSeen` 的作用）。
 *
 * @module dsh-web-host-demo/remote.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import EchoRemote from '@d18/echo-remote'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { createInProcessOwnerPeer } from './remote/carrier.ts'
import { mountRemoteClient } from './remote/client.ts'
import { validateTypertManifest } from '@deepseek-ai/dsh-typert-loader'
import { TYPERT } from '@d18/echo-remote/typert'
import { TYPERT_REMOTE } from '@d18/echo-remote/remote'
import { echoContribution, registerEchoContribution } from './remote/host-contribution.ts'

interface Host {
  readonly ctx: Context
  dispose(): Promise<void>
}

/** Host 侧最小树：registry + remote-access + gateway + 自定义服务。 */
async function startHost(): Promise<Host> {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(Gateway)
  await ctx.plugin(EchoRemote)
  return { ctx, dispose: async () => { await ctx.fiber.dispose() } }
}

test('描述符登记进 ctx.typert.local，端点是 <package>#<namespace>/<method>', async () => {
  const host = await startHost()
  try {
    ctx_register(host.ctx)
    const ids = host.ctx.typert.local.list().map(descriptor => descriptor.id)
    assert.deepEqual(ids, ['@d18/echo-remote#echoRemote/echo'])
    assert.equal(host.ctx.typert.local.get('echoRemote/echo')?.service, 'echoRemote')
  } finally {
    await host.dispose()
  }
})

/** 登记贡献并把 disposer 挂到 ctx effect 上。 */
function ctx_register(ctx: Context): void {
  const unregister = registerEchoContribution(ctx)
  ctx.effect(() => unregister, 'test: echo contribution')
}

test('Client $mount() 之后：ctx.remote.echoRemote.echo() 打到宿主服务，调用序号自增', async () => {
  const host = await startHost()
  ctx_register(host.ctx)
  const client = await mountRemoteClient(host.ctx)
  try {
    const first = await client.ctx.remote.echoRemote.echo('hello')
    if (!first.ok) assert.fail(`first call failed: ${first.error.code} ${first.error.message}`)
    assert.deepEqual(first.value, { service: 'echoRemote', message: 'hello', calls: 1 })

    const second = await client.ctx.remote.echoRemote.echo('again')
    if (!second.ok) assert.fail(`second call failed: ${second.error.code} ${second.error.message}`)
    assert.deepEqual(second.value, { service: 'echoRemote', message: 'again', calls: 2 })
  } finally {
    await client.unmount()
    await client.ctx.fiber.dispose()
    await host.dispose()
  }
})

test('$mount() 卸载后命名空间消失，调用退回「未挂载」而不是幽灵方法', async () => {
  const host = await startHost()
  ctx_register(host.ctx)
  const client = await mountRemoteClient(host.ctx)
  try {
    await client.unmount()
    const remote = client.ctx.remote as unknown as Record<string, unknown>
    assert.equal(remote.echoRemote, undefined)
  } finally {
    await client.ctx.fiber.dispose()
    await host.dispose()
  }
})

test('参数不过 codec / 字段不合 wire 名单：Gateway 自己的失败码，不静默降级', async () => {
  const host = await startHost()
  ctx_register(host.ctx)
  const client = await mountRemoteClient(host.ctx)
  try {
    // 类型不合 codec（number 进 string 位）→ gateway/input-invalid。
    const wrongType = await client.ctx.remote.echoRemote.echo(42 as unknown as string)
    assert.equal(wrongType.ok, false)
    assert.equal(wrongType.ok ? '' : wrongType.error.code, 'gateway/input-invalid')

    // 多余字段不在描述符的 wire 名单里 → gateway/arguments-invalid。
    const badArgs = await host.ctx.typertGateway.invoke({
      namespace: 'echoRemote',
      method: 'echo',
      args: { message: 'x', extra: true },
      peer: createInProcessOwnerPeer(host.ctx).peer,
    }).then(() => undefined, (error: unknown) => error as { code?: string })
    assert.equal(badArgs?.code, 'gateway/arguments-invalid')

    // 端点不存在 → gateway/invocation-unavailable（Gateway 找不到该端点，也没有可回退的 SRC 定义）。
    const unknown = await host.ctx.typertGateway.invoke({
      namespace: 'echoRemote',
      method: 'nope',
      args: {},
      peer: createInProcessOwnerPeer(host.ctx).peer,
    }).then(() => undefined, (error: unknown) => error as { code?: string })
    assert.equal(unknown?.code, 'gateway/invocation-unavailable')
  } finally {
    await client.unmount()
    await client.ctx.fiber.dispose()
    await host.dispose()
  }
})

test('摘掉 strict 描述符之后不回退 SRC：hasSeen 拦住降级', async () => {
  const host = await startHost()
  const unregister = registerEchoContribution(host.ctx)
  try {
    assert.equal(host.ctx.typert.local.hasSeen('echoRemote/echo'), true)
    unregister()
    assert.equal(host.ctx.typert.local.get('echoRemote/echo'), undefined)
    assert.equal(host.ctx.typert.local.hasSeen('echoRemote/echo'), true)
    // 服务本身还在（TypertRemoteService 的 SRC 标记仍可发现），但 Gateway 不会退回 SRC。
    const error = await host.ctx.typertGateway.invoke({
      namespace: 'echoRemote',
      method: 'echo',
      args: { message: 'x' },
      peer: createInProcessOwnerPeer(host.ctx).peer,
    }).then(() => undefined, (failure: unknown) => failure as { code?: string })
    assert.ok(error !== undefined, 'withdrawn strict definition must not silently dispatch')
  } finally {
    await host.dispose()
  }
})

test('手写制品过 typert-loader 的 manifest 校验（形状与生成物同款）', () => {
  const contribution = validateTypertManifest('@d18/echo-remote', TYPERT)
  assert.equal(contribution.package, '@d18/echo-remote')
  assert.equal(contribution.face, 'host')
  assert.deepEqual(contribution.invocations.map(invocation => `${invocation.namespace}/${invocation.method}`), ['echoRemote/echo'])
  assert.equal(contribution.invocations[0]?.parameters[0]?.codec.mode, 'strict')
})

test('贡献对象与描述符同源：$mount 的入参就是 TYPERT_REMOTE.descriptors 的口径', () => {
  const contribution = echoContribution()
  assert.equal(contribution.package, TYPERT_REMOTE.package)
  assert.equal(contribution.descriptors.length, TYPERT_REMOTE.descriptors.length)
  assert.equal(contribution.descriptors[0], TYPERT_REMOTE.descriptors[0])
})
