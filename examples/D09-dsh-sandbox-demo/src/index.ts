/**
 * dsh-sandbox-demo —— 执行后端与边界，全部离线（不跑模型 turn，不需要 key）：
 *   S1 沙箱内写文件并读回（fs-sandbox + tool-fs）；
 *   S2 一次性 shell 命令（pwsh/bash → subprocess-local 的私有 runner 子进程）；
 *   S3 沙箱模式与 workspaceRoot（sandbox-policy）；
 *   S4 观察策略：未读先编辑被拒，读过之后编辑放行（fs-observation-policy）；
 *   S5 /permission 会话级权限切换：read-only 拒写，workspace-write 恢复；
 *   S6 持久终端会话：同一 PTY 跨多次命令保留 cwd 与环境变量（terminal / terminal-bash）；
 *   S7 平台实现差异：本机选中哪个 runner，不可用的实现探测失败就明确报错。
 * 关键认识："能力"和"权限"是两层——工具注册不等于放行，判决发生在沙箱策略与审批策略上。
 * Node 与 Bun 双运行时：Bun 的 subprocess runner 分隔符缝由 runtime/ 迷你层修补。
 *
 * 出题意图：把「工具注册了就能执行吗」拆成能力层与权限层，让学习者亲眼看到同一个
 *   write 工具随会话模式在放行与拒绝之间切换——判决不在工具里，而在沙箱策略缝上；
 *   再用持久终端与平台 runner 探测补上「边界的长尾」：状态属于会话，实现靠探测。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K1] 能力与权限分层 ｜ [K2] 沙箱模式按会话 resolve ｜ [K3] workspaceRoot 取会话 cwd
 *   [K4] 观察策略按会话记忆 ｜ [K5] /permission 联动预设 ｜ [K6] 状态属于会话不属于服务
 *   [K7] 平台链先选后探测 ｜ [K8] 探测是功能性的 ｜ [K9] 候选全不可用即 fail closed
 *   [K10] argv 反推实现 ｜ [K11] 能力探测先行 ｜ [K12] 平台二选一 ｜ [K13] 装配全在 patch 清单
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-commands'
import {
  expectBoundaryBlocked,
  expectPersistentWorked,
  expectPlatformWorked,
  renderPersistentReport,
  renderPlatformReport,
  runPersistentTerminal,
  runPlatformDifferences,
} from './scenarios.ts'
import { currentSelection } from './platform.ts'
import { installConfineProbe } from './confine-probe.ts'
import { findOutsideWriteTarget } from './outside-path.ts'
import { probeTerminalCapability } from './terminal.ts'
import { callTool, preview } from './tools.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')

const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

// [K13] 装配全在 patch 清单：boot() 读两份 YAML 建服务树，26 行边界栈都在
// cordis.patch.yml 里声明——代码里没有一处 ctx.plugin()，场景只做开关与驱动。
const ctx = await boot(
  'dsh-sandbox-demo', CONFIG,
  loadOverlayPatches('dsh-sandbox-demo', PATCH),
  undefined, BASE_URL,
)

// 给 ctx.sandbox.confine() 装一个探针：它不 spawn、不打日志，只把命令 argv 算成包壳后的
// argv；包住它就能在日志里看到「每次 shell 执行都真的过了沙箱」。
const confineProbe = installConfineProbe(ctx)

function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}

const suffix = Date.now().toString(36)
const handle = await ctx.agents.create({
  sessionId: SessionId(`sandbox-${suffix}`),
  meta: { cwd: process.cwd() },
})
const agent = handle.agent

// ── S1：沙箱内写文件并读回 ─────────────────────────────────────────────────
console.log('\n=== S1 沙箱内写文件并读回 ===')
{
  // 文件名带时间戳：观察策略要求覆盖已存在文件前先读过它，
  // 固定文件名会让第二次运行变成"未读先写"，从而误报失败。
  const path = resolve(HOME, `sandbox-write-${suffix}.txt`)
  // [K1] 能力与权限分层：write 工具本身一行没改，放行与否由策略缝按会话模式决定。
  // 换成 read-only 会话，同一个调用立刻被拒（见 S5）——判决不在工具里。
  const write = await callTool(ctx, 'write', { file_path: path, content: '沙箱内写入\n' }, agent)
  console.log(`write：isError=${write.isError}，${preview(write.content, 80)}`)
  assert(!write.isError, '在沙箱内写新文件失败')
  const read = await callTool(ctx, 'read', { file_path: path }, agent)
  console.log(`read：isError=${read.isError}，${preview(read.content, 80)}`)
  assert(!read.isError && read.content.includes('沙箱内写入'), '读回自己写的文件失败')

  // 边界自证：工作区内写成功不等于“走了沙箱”——裸跑也能成功。真正的铁证是越界被拒：
  // 同一个 write 工具、同一会话，只把目标换到工作区外，沙箱当场拒绝。
  // workspace-write 允许写 workspaceRoot、/tmp 与 os.tmpdir()；越界目标必须同时避开三者。
  const outside = findOutsideWriteTarget(process.cwd(), `.d09-outside-${suffix}.txt`)
  let blocked: string
  try {
    blocked = await expectBoundaryBlocked(ctx, agent, outside)
  } finally {
    try {
      rmSync(outside, { force: true })
    } catch (error) {
      console.warn(`清理越界目标失败（不影响越界判定）：${outside}：${String(error)}`)
    }
  }
  console.log(`越界写（工作区外）：被沙箱拦截 → ${preview(blocked, 96)}`)
}

// ── S2：一次性 shell 命令 ──────────────────────────────────────────────────
console.log('\n=== S2 一次性 shell 命令 ===')
{
  // [K12] 平台二选一：一次性 shell 的执行器与工具在 patch 里按平台 disabled 开关，
  // 运行时这里只需要挑对应的工具名——同一份 patch 在 Windows 与 POSIX 都能装配。
  const toolName = process.platform === 'win32' ? 'pwsh' : 'bash'
  const command = process.platform === 'win32' ? "'sandbox ok' | Write-Output" : 'echo "sandbox ok"'
  const before = confineProbe.calls.length
  const result = await callTool(ctx, toolName, { command, description: '演示一次性 shell 命令' }, agent)
  console.log(`${toolName}：isError=${result.isError}，${preview(result.content, 80)}`)
  assert(!result.isError && result.content.includes('sandbox ok'), `${toolName} 执行失败`)

  // 最直接的证据：这条 shell 执行**触发了一次真实的 confine() 调用**。
  // 探针包住了 ctx.sandbox.confine()，所以日志里能看到「哪条命令、什么模式、包成什么」。
  const calls = confineProbe.calls.slice(before)
  assert(calls.length >= 1, '刚才的 shell 执行没有经过 confine()（被绕过了？）')
  for (const call of calls) {
    console.log(
      `confine() 被调用：mode=${call.mode}，包壳=${call.sandboxed ? '✅ 是' : '⛔ 否（裸执行）'}，`
      + `enforcement=${call.enforcement}`,
    )
    console.log(`  入参 argv：${JSON.stringify(call.input)}`)
    console.log(`  包壳首段：${call.first}`)
  }

  // 「这条 shell 真的走了沙箱吗」——最硬的证据不是“它能跑”，而是工具结果自带的沙箱事实：
  // pwsh-sandbox 把真实命令的 argv 交给 ctx.sandbox.confine()，result.value.sandbox 回报
  // mode / enforcement / denied。enforcement=partial 正是 windows-acl 受限 runner 的特征，
  // 裸执行不会有这个字段。
  const sandboxFacts = (result.value as { sandbox?: { mode?: string; enforcement?: string; denied?: boolean } } | undefined)?.sandbox
  if (sandboxFacts === undefined) {
    throw new Error(`断言失败：${toolName} 结果里没有沙箱事实（裸执行？）`)
  }
  console.log(`沙箱事实：mode=${sandboxFacts.mode}，enforcement=${sandboxFacts.enforcement}，denied=${sandboxFacts.denied}`)
  assert(sandboxFacts.mode === 'workspace-write', `执行模式应为 workspace-write，实际 ${sandboxFacts.mode}`)
  assert(sandboxFacts.denied === false, '正常命令不应被沙箱拒')

  // 补充：这条会话的 confine() 会把命令包成什么——首段是受限 runner、带该 runner 的 profile 参数。
  const shellSel = await currentSelection(ctx, agent)
  console.log(`包壳形态：${shellSel.sandboxed ? '✅ 命令交给受限 runner' : '⛔ 裸执行'}（${shellSel.runner}）`)
  console.log(`完整 argv：${JSON.stringify(shellSel.argv)}`)
  assert(shellSel.sandboxed, '一次性 shell 没有被沙箱包壳（裸执行）')
}

// ── S3：沙箱模式 ───────────────────────────────────────────────────────────
console.log('\n=== S3 沙箱模式 ===')
{
  // 服务上没有现成的 mode 字段：部署默认叫 defaultMode，生效策略要按会话
  // resolve()——会话头 cwd 是 workspace-write 边界，会话 sandbox/mode 事件
  // 覆盖部署默认（sandbox-policy/src/index.ts:208-220）。
  const policy = ctx.get('sandboxPolicy' as never) as unknown as {
    defaultMode: string
    workspaceRoot: string
    resolve(request?: { session?: unknown }): { mode: string; workspaceRoot: string }
  }
  // [K2] 沙箱模式按会话 resolve：服务上没有现成的 mode 字段，部署默认叫
  // defaultMode，生效策略要按会话 resolve()——会话头 cwd 是 workspace-write 边界，
  // 会话 sandbox/mode 事件覆盖部署默认（sandbox-policy/src/index.ts:208-220）。
  const resolved = policy.resolve({ session: agent.session })
  console.log(`部署默认：defaultMode=${policy.defaultMode}，fallbackRoot=${policy.workspaceRoot}`)
  console.log(`会话解析：mode=${resolved.mode}，workspaceRoot=${resolved.workspaceRoot}`)
  assert(policy.defaultMode === 'workspace-write', '部署默认应当是 workspace-write（patch 行）')
  assert(resolved.mode === 'workspace-write', '会话解析策略应当是 workspace-write')
}

// ── S4：观察策略——写前必须先读 ─────────────────────────────────────────────
console.log('\n=== S4 观察策略 ===')
{
  const path = resolve(HOME, `sandbox-obs-${suffix}.txt`)
  // 关键：用 node 直接落盘，不经过工具。若用 write 工具建立文件，那次 write
  // 本身就登记了一次"观察"，后面的 edit 自然合法——那样就演示不出策略了。
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'original\n', 'utf8')

  // [K4] 观察策略按会话记忆「读过」：直接落盘的文件没有观察记录，edit 被拒；
  // read 一次之后同样的 edit 放行——这是防「模型凭记忆盲改文件」的缝。
  const blind = await callTool(ctx, 'edit', { file_path: path, old_string: 'original', new_string: 'changed' }, agent)
  console.log(`未读先编辑：isError=${blind.isError}，${preview(blind.content, 80)}`)
  assert(blind.isError, '观察策略应当拒绝未读先编辑')

  await callTool(ctx, 'read', { file_path: path }, agent)
  const informed = await callTool(ctx, 'edit', { file_path: path, old_string: 'original', new_string: 'changed' }, agent)
  console.log(`读过之后编辑：isError=${informed.isError}，${preview(informed.content, 80)}`)
  assert(!informed.isError, '读后编辑应当成功')
}

// ── S5：/permission 会话级权限切换 ─────────────────────────────────────────
console.log('\n=== S5 /permission 切换 ===')
{
  const names = ctx.commands.list(agent).map(command => command.name)
  console.log(`/permission 命令可见：${names.includes('permission')}`)
  assert(names.includes('permission'), '/permission 命令未注册（permission-presets 行）')

  const signal = new AbortController().signal
  // [K5] /permission 一条命令联动沙箱模式与审批策略：三档预设把两者绑在一起，
  // 切一次会话模式，同一条 write 调用就在放行与拒绝之间翻转。
  // ctx.commands.execute
  const toReadOnly = await ctx.commands.execute(agent, '/permission read-only', [], signal)
  console.log(`切到 read-only：kind=${toReadOnly?.result.kind}`)
  assert(toReadOnly?.result.kind === 'success', '/permission read-only 执行失败')

  const deniedPath = resolve(HOME, `sandbox-readonly-${suffix}.txt`)
  const denied = await callTool(ctx, 'write', { file_path: deniedPath, content: '不该写进去\n' }, agent)
  console.log(`read-only 下写：isError=${denied.isError}，${preview(denied.content, 80)}`)
  assert(denied.isError, 'read-only 下写操作应当被拒绝')

  const toWrite = await ctx.commands.execute(agent, '/permission workspace-write', [], signal)
  const restored = await callTool(ctx, 'write', { file_path: deniedPath, content: '恢复后可写\n' }, agent)
  console.log(`切回 workspace-write：kind=${toWrite?.result.kind}，写 isError=${restored.isError}`)
  assert(toWrite?.result.kind === 'success' && !restored.isError, '切回 workspace-write 后应当恢复写入')
}

// ── S6：持久终端会话 ───────────────────────────────────────────────────────
console.log('\n=== S6 持久终端会话 ===')
{
  // 能力探测先行：PTY 建立在 node-pty 原生模块上，加载成功不等于会话能活
  // （本机 Bun 1.4.5 下子进程在就绪前收到 SIGHUP）。探测失败就明确打印原因并
  // 跳过跨命令断言，不把"没跑"记成"跑过"。
  // [K11] 能力探测先行：真起一个 PTY、发一条命令、读回 cwd、再关掉；失败就
  // 打印原因并跳过断言——「模块能加载」与「会话能活」是两件事。
  const capability = await probeTerminalCapability(ctx, agent)
  if (!capability.available) {
    console.log(`能力探测：PTY 后端不可用 → ${capability.reason}`)
    console.log('跳过 S6 的跨命令断言（原因已明确打印；同一场景在 Node 运行时完整跑完）')
  } else {
    const report = await runPersistentTerminal(ctx, agent)
    console.log(renderPersistentReport(report))
    expectPersistentWorked(report)
  }
}

// ── S7：平台实现差异 ───────────────────────────────────────────────────────
console.log('\n=== S7 平台实现差异 ===')
{
  const report = await runPlatformDifferences(ctx, agent)
  console.log(renderPlatformReport(report))
  expectPlatformWorked(report)
}

await handle.dispose()
await ctx.fiber.dispose()
console.log('\nSANDBOX_OK')
