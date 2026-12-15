/**
 * D19 的回归测试：每条断言对应 README 的一个验收点。
 *
 * 覆盖：
 *   S1 namespace 数量与身份（profile entry id = namespace）
 *   S2 `role('secret')` 脱敏（只剩 path/set，无值）
 *   S3 volatile 写入 → 同一 fiber / 同一实例 + revision 递增
 *   S4 revision 冲突（SettingsConflictError）
 *   S5 普通字段边界（settings 拒绝；configEditor 改动 → entry 重载）
 *   S6 非法配置 fail-loud（写入期点名；启动期点名）
 *   补充：写入持久化（reset:false 复用 profile）与 revision 不跨进程
 *
 * 每个用例用自己的 profile 目录（`.dsh-home/profiles/test-*`），跑完删掉；
 * 全程离线，不碰模型、不需要 key。
 *
 * @module d19-settings-demo/settings.test
 */
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { test } from 'node:test'
import { SettingsConflictError } from '@deepseek-ai/dsh-settings'
import Greeter from '../bundle/plugins/greeter.ts'
import Meter from '../bundle/plugins/meter.ts'
import {
  bootSettingsDemo, entryOf, fiberOf, profileDir, readProfilePatch, revisionOf,
  type SettingsDemo,
} from './boot.ts'

/** 测试专用 profile 名：带 pid，避免并发或上次残留互相干扰。 */
let sequence = 0
function nextProfile(): string {
  return `test-${process.pid.toString(36)}-${++sequence}`
}

/** 起一棵独立的树，跑完释放并删掉 profile 目录。 */
async function withDemo(run: (demo: SettingsDemo) => Promise<void>): Promise<void> {
  const name = nextProfile()
  const demo = await bootSettingsDemo({ profileName: name })
  try {
    await run(demo)
  } finally {
    await demo.dispose()
    rmSync(profileDir(name), { recursive: true, force: true })
  }
}

test('S1 namespace 数量与身份：两个 profile entry → 两个 namespace', async () => {
  await withDemo(async ({ ctx }) => {
    const descriptors = ctx.settings.describe()
    assert.equal(descriptors.length, 2, 'describe() 应收敛到恰好两个 namespace')
    assert.deepEqual(descriptors.map((descriptor) => String(descriptor.ns)).sort(), ['greeter', 'meter'])
    for (const descriptor of descriptors) {
      assert.equal(descriptor.applies, 'live')
      assert.equal(descriptor.revision, 0, '刚启动时 revision 从 0 开始')
      assert.equal(typeof descriptor.schema, 'object')
    }
    // 没有 Config 的宿主行不产生 namespace —— namespace 不是「所有 profile entry」。
    assert.ok(!descriptors.some((descriptor) => String(descriptor.ns) === 'settings'))
    assert.ok(!descriptors.some((descriptor) => String(descriptor.ns) === 'config-editor'))
    // 有 Config 但没有 volatile 字段的对照行同样不产生 namespace。
    assert.ok(entryOf(ctx, 'plain')?.fiber?.runtime?.Config !== undefined)
    assert.ok(!descriptors.some((descriptor) => String(descriptor.ns) === 'plain'))
    // 两个业务行确实各是一个 profile entry。
    const ids = [...ctx.loader.entries()].map((row) => row.options.id)
    assert.ok(ids.includes('meter') && ids.includes('greeter'))
  })
})

test('S2 redact：secret 字段只剩 path/set，无值', async () => {
  await withDemo(async ({ ctx }) => {
    const redacted = ctx.settings.describe({ redactSecrets: true })
    for (const descriptor of redacted) {
      const value = descriptor.value as Record<string, unknown>
      assert.ok(!('token' in value), `${String(descriptor.ns)} 的 wire 视图不应含 token`)
      assert.deepEqual(descriptor.secrets, [{ path: ['token'], set: true }])
    }
    // 反向对照：本地（不脱敏）视图里确实有值，否则上面的断言是空转。
    const local = ctx.settings.describe().find((descriptor) => descriptor.ns === 'meter')
    assert.equal((local?.value as Record<string, unknown>)['token'], 'sk-d19-meter-demo-secret')
    // schema 本身声明了 volatile 与 secret —— 脱敏来自 role，不来自字段名。
    assert.equal(Meter.Config.dict?.token?.meta.role, 'secret')
    assert.equal(Meter.Config.dict?.sampleIntervalMs?.meta.volatile, true)
    assert.equal(Greeter.Config.dict?.token?.meta.role, 'secret')
  })
})

test('S3 volatile 写入：同一 fiber、同一实例，revision 递增', async () => {
  await withDemo(async ({ ctx, profile }) => {
    const entry = entryOf(ctx, 'meter')
    assert.ok(entry?.fiber !== undefined)
    const fiberBefore = entry.fiber
    const before = ctx.meter.snapshot()
    const revisionBefore = revisionOf(ctx, 'meter')

    await ctx.settings.update('meter', { sampleIntervalMs: 250 }, revisionBefore)

    // 身份：fiber 对象、fiber uid、插件实例三者都没换。
    assert.equal(entry.fiber, fiberBefore, 'fiber 对象应保持同一个')
    assert.equal(fiberOf(ctx, 'meter'), fiberBefore)
    const after = ctx.meter.snapshot()
    assert.equal(after.fiberUid, before.fiberUid)
    assert.equal(after.instanceId, before.instanceId, '实例未重建')
    // 可观察计数：volatile-update 到达一次，且只带这一个路径。
    assert.equal(after.volatileUpdates, 1)
    assert.deepEqual(after.lastVolatilePaths, ['sampleIntervalMs'])
    assert.equal(before.values.sampleIntervalMs, 1000)
    assert.equal(after.values.sampleIntervalMs, 250)
    // revision：describe() 观察到的版本号递增。
    assert.equal(revisionOf(ctx, 'meter'), revisionBefore + 1)
    // 持久化：写入落在 profile patch 的 user 行里。
    assert.match(readProfilePatch(profile), /sampleIntervalMs: 250/)
  })
})

test('S3b revision 冲突：陈旧 revision 被 SettingsConflictError 拒绝', async () => {
  await withDemo(async ({ ctx }) => {
    const stale = revisionOf(ctx, 'meter')
    await ctx.settings.update('meter', { mode: 'idle' }, stale)
    assert.equal(revisionOf(ctx, 'meter'), stale + 1)
    await assert.rejects(
      ctx.settings.update('meter', { mode: 'fast' }, stale),
      (error: unknown) => {
        assert.ok(error instanceof SettingsConflictError)
        assert.equal(error.code, 'SETTINGS_CONFLICT')
        assert.equal(error.expected, stale)
        assert.equal(error.actual, stale + 1)
        return true
      },
    )
    assert.equal(revisionOf(ctx, 'meter'), stale + 1, '被拒绝的写入不推进 revision')
    assert.equal(ctx.meter.snapshot().values.mode, 'idle')
  })
})

test('S5 普通字段：settings 拒绝；configEditor 改动 → entry 重载', async () => {
  await withDemo(async ({ ctx, profile }) => {
    // settings 只碰 volatile 字段。
    await assert.rejects(ctx.settings.update('meter', { label: 'renamed' }), /not volatile/)

    // 路径写：只改命名路径，wire 视图里看不到的 secret 不被删掉。
    const revisionBefore = revisionOf(ctx, 'meter')
    await ctx.settings.mutate('meter', [{ op: 'set', path: ['sampleIntervalMs'], value: 500 }], revisionBefore)
    const redacted = ctx.settings.describe({ redactSecrets: true }).find((descriptor) => descriptor.ns === 'meter')
    assert.deepEqual(redacted?.secrets, [{ path: ['token'], set: true }])
    assert.ok(readProfilePatch(profile).includes('sk-d19-meter-demo-secret'))
    assert.equal(revisionOf(ctx, 'meter'), revisionBefore + 1)

    // 普通字段必须走完整配置路径（configEditor）：代价是 entry 重载。
    const meterInstance = ctx.meter.instanceId
    const greeterEntry = entryOf(ctx, 'greeter')
    assert.ok(greeterEntry !== undefined)
    const oldGreeter = ctx.greeter
    const before = oldGreeter.snapshot()
    const greeterRevision = revisionOf(ctx, 'greeter')
    await ctx.configEditor.edit(greeterEntry, (current) => ({ ...current, label: 'greeter-v2' }))
    const after = ctx.greeter.snapshot()
    assert.notEqual(after.instanceId, before.instanceId, '插件实例应被重建')
    assert.equal(after.fiberUid, before.fiberUid, 'fiber uid 不变：是 entry 内重载')
    assert.equal(after.values.label, 'greeter-v2')
    assert.equal(revisionOf(ctx, 'greeter'), greeterRevision + 1)
    assert.equal(ctx.meter.instanceId, meterInstance, '另一个 namespace 不受牵连')

    // 重载后旧实例的 listener 随 fiber 回收。
    await ctx.settings.update('greeter', { greeting: 'hi' }, revisionOf(ctx, 'greeter'))
    assert.equal(oldGreeter.snapshot().volatileUpdates, 0)
    assert.equal(ctx.greeter.snapshot().volatileUpdates, 1)
    assert.equal(ctx.greeter.render(), 'hi!')
  })
})

test('S6 fail-loud（写入期）：schema 点名字段，文件与 revision 不动', async () => {
  await withDemo(async ({ ctx, profile }) => {
    const yamlBefore = readProfilePatch(profile)
    const revisionBefore = revisionOf(ctx, 'meter')
    await assert.rejects(
      ctx.settings.update('meter', { mode: 'turbo' }, revisionBefore),
      /mode/,
    )
    await assert.rejects(
      ctx.settings.update('meter', { sampleIntervalMs: 'soon' }, revisionBefore),
      /sampleIntervalMs/,
    )
    assert.equal(readProfilePatch(profile), yamlBefore, '校验失败不落盘')
    assert.equal(revisionOf(ctx, 'meter'), revisionBefore)
    assert.equal(ctx.meter.snapshot().values.mode, 'fast')
    assert.equal(ctx.meter.snapshot().values.sampleIntervalMs, 1000)
  })
})

test('S6b fail-loud（启动期）：loader 拒绝该行，启动审计抛错并点名字段', async () => {
  const name = nextProfile()
  try {
    await assert.rejects(
      bootSettingsDemo({ profileName: name, patchTemplate: 'cordis.broken.patch.yml' }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /profile entry "meter"/)
        assert.match(error.message, /sampleIntervalMs/)
        return true
      },
    )
  } finally {
    rmSync(profileDir(name), { recursive: true, force: true })
  }
})

test('S7 写入持久化：reset:false 复用 profile 时 user 层还在，revision 重启归零', async () => {
  const name = nextProfile()
  try {
    const first = await bootSettingsDemo({ profileName: name })
    try {
      await first.ctx.settings.update('meter', { mode: 'idle' }, revisionOf(first.ctx, 'meter'))
      assert.equal(revisionOf(first.ctx, 'meter'), 1)
    } finally {
      await first.dispose()
    }

    const second = await bootSettingsDemo({ profileName: name, reset: false })
    try {
      const descriptor = second.ctx.settings.describe({ redactSecrets: true })
        .find((row) => row.ns === 'meter')
      assert.equal((descriptor?.user as Record<string, unknown> | undefined)?.['mode'], 'idle')
      assert.equal(second.ctx.meter.snapshot().values.mode, 'idle')
      assert.equal(revisionOf(second.ctx, 'meter'), 0, 'revision 是进程内版本号，重启从 0 开始')
    } finally {
      await second.dispose()
    }
  } finally {
    rmSync(profileDir(name), { recursive: true, force: true })
  }
})
