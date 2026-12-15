/**
 * D19 · 配置命名空间 —— 一次离线跑完七个场景：
 *   S1 namespace = profile entry id（两个 entry → 两个 namespace）
 *   S2 `role('secret')` 字段跨 wire 只剩 path/set
 *   S3 写 volatile 字段 → 同一 fiber、同一实例，只提交值（revision +1）
 *   S4 revision 冲突 → SettingsConflictError
 *   S5 热重载边界：普通字段只能重挂载；路径写保留 secret
 *   S6 非法写入 fail-loud：schema 点名字段，文件与 revision 不动
 *   S7 独立进程里的 fail-loud：非法配置启动 / 非法写入，退出码 1
 *
 * 全部离线：不碰模型、不需要任何 key。
 *
 * 出题意图：把「配置项」建模成 namespace 这件事拆开——namespace 的身份是 profile entry id，
 *   secret 怎么跨 wire 脱敏、volatile 写入为什么不重启、revision 怎么拒绝陈旧写入，
 *   七段场景各打中一条边界。
 * 知识点锚点：[K1] [K2] [K3] [K4] [K5] [K7] [K8] [K9] [K10] [K11] [K14]（编号见 README「0 知识点清单」）
 *
 * @module d19-settings-demo
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type z from '@deepseek-ai/schemastery'
import { SettingsConflictError, type SettingsDescriptor } from '@deepseek-ai/dsh-settings'
import {
  bootSettingsDemo, DEMO_ROOT, entryOf, isActive, readProfilePatch, revisionOf, stateNameOf,
  type SettingsDemo,
} from './boot.ts'

/** 场景断言：失败只记账，末尾统一抛，保证一次跑完能看到全部结果。 */
const failures: string[] = []

function expect(label: string, condition: boolean): void {
  if (!condition) failures.push(label)
  console.log(`  ${condition ? '✓' : '✗'} ${label}`)
}

function rule(title: string): void {
  console.log(`\n=== ${title} ===`)
}

/** schema 的字段标记（来自插件 static Config 本身，不是表单投影）。 */
// [K2] 字段标记直接读插件 static Config，不从 describe() 的投影反推——
// 投影是 volatile-only 的，反推不出哪些字段是 volatile。
function fieldMarks(schema: z | undefined): string {
  const dict = schema?.dict ?? {}
  return Object.entries(dict).map(([key, child]) => {
    const marks: string[] = []
    if (child.meta.volatile) marks.push('volatile')
    if (child.meta.role === 'secret') marks.push('secret')
    return `${key}${marks.length > 0 ? `[${marks.join('+')}]` : '[ordinary]'}`
  }).join(' ')
}

/** 从写目标文件里截出某一行的 YAML。 */
function rowOf(text: string, id: string): string {
  const lines = text.split('\n')
  const index = lines.findLastIndex((line) => line.trim() === `- id: ${id}`)
  return index < 0 ? '(patch 里没有该行)' : lines.slice(index).join('\n').trimEnd()
}

function printDescriptor(descriptor: SettingsDescriptor): void {
  const secrets = descriptor.secrets?.map((secret) => `${secret.path.join('.')}=${secret.set ? 'set' : 'unset'}`).join(', ')
  console.log(`  ${String(descriptor.ns).padEnd(8)} revision=${descriptor.revision} applies=${descriptor.applies} autoGenerate=${descriptor.autoGenerate}${secrets === undefined ? '' : ` secrets=[${secrets}]`}`)
}

// ── S1：namespace = profile entry id ───────────────────────────────────────
function scenarioNamespaces(ctx: Context): void {
  rule('S1 namespace = profile entry id')
  const descriptors = ctx.settings.describe()
  const names = new Set(descriptors.map((descriptor) => String(descriptor.ns)))
  console.log('profile entries → namespace：')
  // [K1] namespace 的身份是 profile entry id：行在根 Include、id 唯一、fiber ACTIVE、
  // Config 里至少一个 volatile 字段——四条同时成立才有 namespace。
  for (const entry of ctx.loader.entries()) {
    const id = entry.options.id
    const reason = names.has(id)
      ? 'namespace'
      : entry.fiber?.runtime?.Config === undefined ? '无 Config → 无 namespace' : '无 volatile 字段 → 无 namespace'
    console.log(`  ${id.padEnd(14)} ${stateNameOf(ctx, id).padEnd(7)} ${reason}`)
  }
  console.log(`describe() → ${descriptors.length} 个 namespace`)
  for (const descriptor of descriptors) printDescriptor(descriptor)

  expect('namespace 恰好两个：greeter、meter', [...names].sort().join(',') === 'greeter,meter')
  expect('config-editor / settings 没有 Config → 不产生 namespace', !names.has('config-editor') && !names.has('settings'))
  expect('plain 有 Config 但没有 volatile 字段 → 也不产生 namespace',
    entryOf(ctx, 'plain')?.fiber?.runtime?.Config !== undefined && !names.has('plain'))

  // schema 从已装配的 fiber 上读——runner 不 import 插件实现，字段标记也不会与真实 schema 漂移。
  // cordis 把 runtime.Config 泛型化成 StandardSchemaV1，这里窄断言回插件声明的 schemastery schema。
  const meterConfig = entryOf(ctx, 'meter')?.fiber?.runtime?.Config as z | undefined
  const greeterConfig = entryOf(ctx, 'greeter')?.fiber?.runtime?.Config as z | undefined
  console.log('插件 static Config 的字段标记：')
  console.log(`  meter   ${fieldMarks(meterConfig)}`)
  console.log(`  greeter ${fieldMarks(greeterConfig)}`)
  expect('两个 schema 都声明了 volatile 与 secret 字段',
    fieldMarks(meterConfig).includes('volatile') && fieldMarks(meterConfig).includes('secret')
    && fieldMarks(greeterConfig).includes('volatile') && fieldMarks(greeterConfig).includes('secret'))
}

// ── S2：secret 脱敏 ────────────────────────────────────────────────────────
function scenarioRedact(ctx: Context): void {
  rule('S2 role("secret")：跨 wire 只剩 path / set')
  // [K3] secret 跨 wire 只剩 path/set：值被删掉而不是替换成 ***，
  // 槽位照报（set=false 也报），表单才能画 write-only 输入框。
  const redacted = ctx.settings.describe({ redactSecrets: true })
  for (const descriptor of redacted) {
    const value = descriptor.value as Record<string, unknown>
    const slot = descriptor.secrets?.find((secret) => secret.path.join('.') === 'token')
    console.log(`  ${String(descriptor.ns).padEnd(8)} value=${JSON.stringify(value)} secrets=${JSON.stringify(descriptor.secrets)}`)
    expect(`${String(descriptor.ns)} 的 value 不含 token`, !('token' in value))
    expect(`${String(descriptor.ns)} 报出 token 槽位且 set=true`, slot?.set === true)
  }
  // [K4] 脱敏只保护「值离开本进程」这条路径：宿主进程内的未脱敏视图仍有值。
  const local = ctx.settings.describe().find((descriptor) => descriptor.ns === 'meter')
  const token = (local?.value as Record<string, unknown> | undefined)?.['token']
  console.log(`  未脱敏的本地视图（宿主进程内）：token 存在=${typeof token === 'string' && token.length > 0}`)
  expect('脱敏是可观测的：本地视图仍有值，redactSecrets 视图没有', typeof token === 'string' && token.length > 0)
}

// ── S3：volatile 写入 → 原位提交 ───────────────────────────────────────────
async function scenarioVolatile(ctx: Context, demo: SettingsDemo): Promise<void> {
  rule('S3 写 volatile 字段 → 同一 fiber / 同一实例，只提交值')
  const entry = entryOf(ctx, 'meter')
  if (entry === undefined) throw new Error('meter entry 不见了')
  const fiberBefore: Fiber | undefined = entry.fiber
  const before = ctx.meter.snapshot()
  const revisionBefore = revisionOf(ctx, 'meter')
  console.log(`before: fiber uid=${before.fiberUid} instance=${before.instanceId} revision=${revisionBefore} ${ctx.meter.report()}`)

  // [K5] volatile 写入是「同一 fiber、同一实例，只提交值」：不重建插件、不重挂载 entry。
  await ctx.settings.update('meter', { sampleIntervalMs: 250 }, revisionBefore)

  const after = ctx.meter.snapshot()
  const revisionAfter = revisionOf(ctx, 'meter')
  console.log(`after : fiber uid=${after.fiberUid} instance=${after.instanceId} revision=${revisionAfter} ${ctx.meter.report()}`)
  console.log(`  loader entry.fiber 仍是同一对象：${entry.fiber === fiberBefore}`)
  console.log(`  loader/volatile-update：${after.volatileUpdates} 次，paths=${JSON.stringify(after.lastVolatilePaths)}`)

  expect('fiber 对象未变（不是重启）', entry.fiber === fiberBefore && after.fiberUid === before.fiberUid)
  expect('插件实例未变（没有重挂载）', after.instanceId === before.instanceId)
  expect('volatile-update 恰好一次，路径 sampleIntervalMs',
    after.volatileUpdates === 1 && after.lastVolatilePaths.join(',') === 'sampleIntervalMs')
  expect('活引用已提交：1000 → 250', before.values.sampleIntervalMs === 1000 && after.values.sampleIntervalMs === 250)
  expect(`revision 递增：${revisionBefore} → ${revisionAfter}`, revisionAfter === revisionBefore + 1)

  const layers = ctx.settings.describe({ redactSecrets: true }).find((descriptor) => descriptor.ns === 'meter')
  console.log(`  describe 分层：base=${JSON.stringify(layers?.base)} user=${JSON.stringify(layers?.user)}`)
  expect('base 仍是 bundle 层的 1000，user 是本次写入的 250',
    (layers?.base as Record<string, unknown> | undefined)?.['sampleIntervalMs'] === 1000
    && (layers?.user as Record<string, unknown> | undefined)?.['sampleIntervalMs'] === 250)
  console.log('写入目标（profile patch 的 user 行）：')
  console.log(rowOf(readProfilePatch(demo.profile), 'meter').split('\n').map((line) => `  ${line}`).join('\n'))
}

// ── S4：revision 冲突 ──────────────────────────────────────────────────────
async function scenarioConflict(ctx: Context): Promise<void> {
  rule('S4 revision 冲突：拿已消费的 revision 再写会被拒绝')
  const stale = revisionOf(ctx, 'meter')
  // [K7] revision 是读者视角的版本号：拿已消费的 revision 再写会被 SettingsConflictError 拒绝，
  // 被拒绝的写入既不改文件也不推进 revision。
  await ctx.settings.update('meter', { mode: 'idle' }, stale)
  console.log(`  先用 revision=${stale} 写 mode=idle → 现在 revision=${revisionOf(ctx, 'meter')}`)
  try {
    await ctx.settings.update('meter', { mode: 'fast' }, stale)
    expect('旧 revision 的第二次写入应被拒绝', false)
  } catch (error) {
    const conflict = error as SettingsConflictError
    console.log(`  ${conflict.name} code=${conflict.code} expected=${conflict.expected} actual=${conflict.actual}`)
    console.log(`  ${conflict.message}`)
    expect('错误是 SettingsConflictError 且带机器可读 code',
      conflict instanceof SettingsConflictError && conflict.code === 'SETTINGS_CONFLICT')
    expect('expected/actual 指向陈旧 revision', conflict.expected === stale && conflict.actual === stale + 1)
  }
  expect('被拒绝的写入没有推进 revision', revisionOf(ctx, 'meter') === stale + 1)
  expect('mode 仍是第一次写入的 idle', ctx.meter.snapshot().values.mode === 'idle')
}

// ── S5：热重载边界 + 路径写保留 secret ────────────────────────────────────
async function scenarioBoundary(ctx: Context, demo: SettingsDemo): Promise<void> {
  rule('S5 热重载边界：普通字段重挂载，路径写保留 secret')
  // [K8] settings 只允许改 volatile 字段：普通字段被点名拒绝（不是静默忽略）。
  try {
    await ctx.settings.update('meter', { label: 'renamed' })
    expect('settings 应拒绝普通字段', false)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.log(`  settings.update({ label }) → ${message}`)
    expect('普通字段被点名拒绝（不是 volatile）', message.includes('label') && message.includes('not volatile'))
  }

  const revisionBefore = revisionOf(ctx, 'meter')
  // [K10] 路径写（mutate）只改点名的 volatile 节点：wire 看不到的 secret 不会被顺手删掉。
  await ctx.settings.mutate('meter', [{ op: 'set', path: ['sampleIntervalMs'], value: 500 }], revisionBefore)
  const yaml = readProfilePatch(demo.profile)
  const redacted = ctx.settings.describe({ redactSecrets: true }).find((descriptor) => descriptor.ns === 'meter')
  console.log(`  路径写 sampleIntervalMs=500 → revision=${revisionOf(ctx, 'meter')}，redacted 视图=${JSON.stringify(redacted?.value)}`)
  expect('路径写推进 revision', revisionOf(ctx, 'meter') === revisionBefore + 1)
  expect('路径写没有删掉 wire 看不到的 secret（patch 文件仍有值）', yaml.includes('sk-d19-meter-demo-secret'))
  expect('redacted 视图仍报告 token set=true', redacted?.secrets?.some((secret) => secret.path.join('.') === 'token' && secret.set) === true)

  const meterInstance = ctx.meter.instanceId
  const greeterEntry = entryOf(ctx, 'greeter')
  if (greeterEntry === undefined) throw new Error('greeter entry 不见了')
  const oldGreeter = ctx.greeter
  const greeterBefore = oldGreeter.snapshot()
  const greeterRevision = revisionOf(ctx, 'greeter')
  console.log('  改 greeter 的普通字段 label（settings 不允许，走 configEditor.edit 的完整配置路径）…')
  // [K9] 普通字段只能走 configEditor.edit 的完整配置路径：Loader 走普通 update、
  // entry 内重载——实例换新、fiber uid 不变。
  await ctx.configEditor.edit(greeterEntry, (current) => ({ ...current, label: 'greeter-v2' }))
  const greeterAfter = ctx.greeter.snapshot()
  console.log(`  greeter: fiber uid ${greeterBefore.fiberUid} → ${greeterAfter.fiberUid}，实例 ${greeterBefore.instanceId} → ${greeterAfter.instanceId}，revision ${greeterRevision} → ${revisionOf(ctx, 'greeter')}`)
  expect('普通字段改动换掉了插件实例（entry 重载）', greeterAfter.instanceId !== greeterBefore.instanceId)
  expect('fiber uid 未变：是 entry 内重载，不是整个 ctx 重建', greeterAfter.fiberUid === greeterBefore.fiberUid)
  expect('新值已生效', greeterAfter.values.label === 'greeter-v2')
  expect('另一个 namespace（meter）完全没被牵连', ctx.meter.instanceId === meterInstance)

  await ctx.settings.update('greeter', { greeting: 'hi' }, revisionOf(ctx, 'greeter'))
  console.log(`  重挂载后再写 volatile：新实例收到 ${ctx.greeter.snapshot().volatileUpdates} 次，旧实例收到 ${oldGreeter.snapshot().volatileUpdates} 次`)
  expect('旧实例的 listener 随 fiber 一起回收', oldGreeter.snapshot().volatileUpdates === 0)
  expect('新实例收到这次的 volatile 更新', ctx.greeter.snapshot().volatileUpdates === 1 && ctx.greeter.render() === 'hi!')
}

// ── S6：非法写入 fail-loud（进程内） ──────────────────────────────────────
async function scenarioReject(ctx: Context, demo: SettingsDemo): Promise<void> {
  rule('S6 fail-loud：非法写入点名字段，文件 / revision / 运行值都不动')
  const yamlBefore = readProfilePatch(demo.profile)
  const revisionBefore = revisionOf(ctx, 'meter')
  const modeBefore = ctx.meter.snapshot().values.mode

  // [K11] 写入期 fail-loud：schema 点名字段，patch 文件 / revision / 运行值三者都不动。
  for (const [label, patch, field] of [
    ['枚举外', { mode: 'turbo' }, 'mode'],
    ['类型错', { sampleIntervalMs: 'soon' }, 'sampleIntervalMs'],
  ] as const) {
    try {
      await ctx.settings.update('meter', patch, revisionBefore)
      expect(`${label}的写入应被拒绝`, false)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const compact = message.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).join(' / ')
      console.log(`  ${label} → ${compact}`)
      expect(`${label}错误点名字段 ${field}`, message.includes(field))
    }
  }
  expect('patch 文件未被改动', readProfilePatch(demo.profile) === yamlBefore)
  expect('revision 未变', revisionOf(ctx, 'meter') === revisionBefore)
  expect('运行值未变（仍 ACTIVE）', ctx.meter.snapshot().values.mode === modeBefore && isActive(ctx, 'meter') && ctx.meter.snapshot().values.sampleIntervalMs === 500)
}

// ── S7：子进程 fail-loud → 退出码 1 ───────────────────────────────────────
interface ChildRun {
  readonly scenario: string
  readonly command: string
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** 起一个独立进程跑同一入口的某个场景。 */
// [K14] 独立进程 fail-loud：两种非法场景（启动期 / 写入期）都以非零退出码收场。
function runChild(scenario: string): ChildRun {
  const script = fileURLToPath(import.meta.url)
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href
  const args = process.versions.bun !== undefined
    ? [script, `--scenario=${scenario}`]
    : ['--import', tsx, script, `--scenario=${scenario}`]
  const result = spawnSync(process.execPath, args, { cwd: DEMO_ROOT, encoding: 'utf8', env: process.env })
  return {
    scenario,
    // 打印用中性写法：真实命令是 `node --import tsx/esm …` 或 `bun …`，
    // 这样 Node / Bun 两次运行的输出除首行 runtime 标识外逐行一致。
    command: `<runtime> src/index.ts --scenario=${scenario}`,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

/** 去掉栈帧与空行，留下「点名 + 结论」。 */
function compact(text: string): string {
  const lines = text.split('\n').filter((line) => line.trim().length > 0 && !/^\s+at /.test(line))
  const shown = lines.slice(0, 8)
  return [...shown, ...(lines.length > shown.length ? [`…（省略 ${lines.length - shown.length} 行，多为 loader 栈帧）`] : [])].join('\n')
}

function reportChild(run: ChildRun): void {
  console.log(`\n  $ ${run.command}`)
  const output = compact(`${run.stdout}\n${run.stderr}`)
  if (output.length > 0) console.log(output.split('\n').map((line) => `  ${line}`).join('\n'))
  console.log(`  exit code = ${String(run.status)}`)
}

function scenarioChildren(): void {
  rule('S7 独立进程 fail-loud：不合法配置 → 非零退出')
  const startup = runChild('invalid-startup')
  reportChild(startup)
  expect('非法配置启动：退出码非 0', startup.status !== 0)
  expect('非法配置启动：输出点名 sampleIntervalMs',
    `${startup.stdout}\n${startup.stderr}`.includes('sampleIntervalMs'))

  const write = runChild('reject-write')
  reportChild(write)
  expect('非法写入：退出码非 0', write.status !== 0)
  expect('非法写入：输出点名 mode', `${write.stdout}\n${write.stderr}`.includes('mode'))
}

// ── 子进程入口：这两个场景故意不 catch ────────────────────────────────────
async function runInvalidStartup(): Promise<void> {
  const demo = await bootSettingsDemo({ profileName: 'child-invalid-startup', patchTemplate: 'cordis.broken.patch.yml' })
  // 到不了这里：bootSettingsDemo 自带的启动审计会先抛。
  await demo.dispose()
  throw new Error('invalid-startup 夹具失效：带非法配置的服务树竟然启动了')
}

async function runRejectWrite(): Promise<void> {
  const demo = await bootSettingsDemo({ profileName: 'child-reject-write' })
  try {
    await demo.ctx.settings.update('meter', { mode: 'turbo' })
    throw new Error('reject-write 夹具失效：非法值竟然写进去了')
  } finally {
    await demo.dispose()
  }
}

// ── 主流程 ────────────────────────────────────────────────────────────────
async function runDemo(): Promise<void> {
  console.log(`runtime = ${process.versions.bun !== undefined ? `bun ${process.versions.bun}` : `node ${process.version}`}`)
  const demo = await bootSettingsDemo()
  try {
    console.log(`profile = ${demo.profile.dir}`)
    console.log(`write target = ${demo.profile.patchPath}`)
    scenarioNamespaces(demo.ctx)
    scenarioRedact(demo.ctx)
    await scenarioVolatile(demo.ctx, demo)
    await scenarioConflict(demo.ctx)
    await scenarioBoundary(demo.ctx, demo)
    await scenarioReject(demo.ctx, demo)
  } finally {
    await demo.dispose()
  }
  scenarioChildren()
  if (failures.length > 0) {
    throw new Error(`${failures.length} 条断言失败：\n  - ${failures.join('\n  - ')}`)
  }
  console.log('\nD19_SETTINGS_OK')
}

const scenario = process.argv.slice(2)
  .find((argument) => argument.startsWith('--scenario='))
  ?.slice('--scenario='.length) ?? 'demo'

try {
  if (scenario === 'demo') await runDemo()
  else if (scenario === 'invalid-startup') await runInvalidStartup()
  else if (scenario === 'reject-write') await runRejectWrite()
  else throw new Error(`未知场景 "${scenario}"（可用：demo、invalid-startup、reject-write）`)
} catch (error) {
  console.error(`\nFATAL: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
