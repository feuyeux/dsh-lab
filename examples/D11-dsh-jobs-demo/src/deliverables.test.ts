/**
 * deliverables.test.ts —— D11 补的场景（TODO.md §3 的 17 号缺口）的硬验收：
 * `deliverables`（`tool-present` / `workspace-changes`）与 `workspace` 的归属关系。
 *
 * 与 `pnpm start` 的 S6 共用同一个场景（`runDeliverables`）：真实树、真实 turn、
 * 真实 `present` 工具与记录器，断言只跑生产同一路径。测试额外做三件 `start`
 * 里不适合做的事：
 *   1. 在临时 `DSH_HOME` + 临时 workspace 根里跑，绝不碰工程内的 `.dsh-home`；
 *   2. 直接向 `ctx.workspaceRegistry` / `ctx.workspaceChanges` 发难：跨 workspace
 *      挂载必须被拒、子目录不是独立账本、按会话 id 寻址不能串；
 *   3. 把归属拆成两层分别断言——目录归 workspace、声明归会话。
 *
 * 反向验证过两次变红（改坏 → 跑红 → 改回）：
 *   1. 把会话 A 的产物清单改从**会话 B 的事件流**里取（正是"串"的样子），
 *      场景内部的「会话 A 应当恰好一条 present 记录」立刻失败；
 *   2. 把 A 的摘要查询键换成 `sessionB`（跨会话取摘要），内部断言
 *      「A 摘要的 cwd 应是 alpha」失败——`ctx.workspaceChanges` 按会话寻址的
 *      约束因此是可执行的，而不是叙述。
 * 包侧校验（`attachSession` 的 header cwd 比较、recorder 的 cwd 取值）不在本工程
 * 可改范围，测试 3/6 通过公开 API 的反例把它们的**可观察后果**钉住。
 *
 * @module dsh-jobs-demo/deliverables.test
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { runDeliverables, type DeliverableScenario } from './deliverables.ts'

const PROJECT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href

// 临时 HOME 与临时 workspace 根：会话日志、存储域、产物全部落在临时目录里。
// realpath 用来把 macOS 的 /var → /private/var 提前解掉——`present` 记的是
// 解析后的绝对路径，测试不先规范化就会在"路径相等"上误报。
const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'd11-deliverables-home-')))
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'd11-deliverables-ws-')))

const ctx = await boot(
  'dsh-jobs-demo-test',
  resolve(PROJECT, 'cordis.yml'),
  loadOverlayPatches('dsh-jobs-demo', resolve(PROJECT, 'cordis.patch.yml')),
  undefined,
  BASE_URL,
)

const scenario: DeliverableScenario = await runDeliverables(ctx, ROOT)
const facts = scenario.facts

after(async () => {
  await scenario.dispose()
  await ctx.fiber.dispose()
  rmSync(ROOT, { recursive: true, force: true })
  rmSync(HOME, { recursive: true, force: true })
})

test('deliverables：present 的产物记在声明它的会话里，目录归属由 workspace 账本判定', async () => {
  // 声明侧：每条记录都落在自己会话的日志里，turn 号是声明时的那次 turn。
  assert.equal(facts.alphaDeliveries.length, 1)
  assert.equal(facts.betaDeliveries.length, 2)
  assert.equal(facts.alphaDeliveries[0]?.turn, 1)
  assert.equal(facts.alphaDeliveries[0]?.path, join(facts.alphaPath, 'report.md'))
  assert.equal(facts.alphaDeliveries[0]?.description, 'alpha 报告')
  assert.equal(facts.betaDeliveries[0]?.path, join(facts.betaPath, 'report.md'))

  // 目录侧：产物路径落在哪个 workspace 的目录树里，由账本的登记目录决定。
  const alphaOwner = await ctx.workspaceRegistry.resolveByPath(facts.alphaPath)
  const betaOwner = await ctx.workspaceRegistry.resolveByPath(facts.betaPath)
  assert.equal(String(alphaOwner?.id), facts.alphaWorkspaceId)
  assert.equal(String(betaOwner?.id), facts.betaWorkspaceId)
  assert.equal(facts.subDirectoryOwned, false, 'beta/sub 不是独立 workspace')
  assert.equal(facts.workspaceCountAfterCleanup, 0)
  assert.equal(facts.workspaceCountAfterSetup, 2)
})

test('deliverables：同名 report.md 在两个 workspace 各自成条，绝对路径互不覆盖', () => {
  const alpha = facts.alphaDeliveries[0]
  const beta = facts.betaDeliveries[0]
  assert.notEqual(alpha?.path, beta?.path)
  assert.ok(alpha?.path.endsWith(join('alpha', 'report.md')) === true)
  assert.ok(beta?.path.endsWith(join('beta', 'report.md')) === true)
  // 两条声明各自带自己的说明，没有互相污染。
  assert.notEqual(alpha?.description, beta?.description)
  assert.equal(beta?.description, 'beta 报告')
})

test('deliverables：换工作目录不改归属——相对路径落到 beta/sub，声明仍是会话 B', () => {
  const moved = facts.betaDeliveries[1]
  assert.equal(moved?.turn, 2)
  assert.equal(moved?.path, join(facts.betaSubPath, 'notes.md'))
  assert.equal(moved?.description, '子目录记录')
  // 目录换了，摘要根跟着 workspace-root/change 移动：第二份摘要的 cwd 是 beta/sub。
  const second = facts.betaSummaries[1]
  assert.equal(second?.turn, 2)
  assert.equal(second?.cwd, facts.betaSubPath)
  assert.equal(second?.files[0]?.path, 'notes.md')
  assert.equal(second?.files[0]?.display, 'notes.md')
  // 第一份摘要（turn 1）不受第二次 turn 影响。
  assert.equal(facts.betaSummaries[0]?.files[0]?.path, 'report.md')
})

test('workspace-changes：摘要按会话隔离，只含自己工作目录的改动，cwd 跟随当前工作目录', () => {
  assert.equal(facts.alphaSummaries.length, 1)
  assert.equal(facts.betaSummaries.length, 2)
  const alpha = facts.alphaSummaries[0]
  assert.equal(alpha?.turn, 1)
  assert.equal(alpha?.cwd, facts.alphaPath)
  assert.equal(alpha?.total, 1)
  assert.equal(alpha?.files[0]?.path, 'report.md')
  assert.equal(alpha?.files[0]?.added, 2)
  assert.equal(alpha?.files[0]?.deleted, 0)
  // A 的摘要里不出现 B 的文件；B 的摘要里也不出现 A 的文件。
  assert.equal(alpha?.files.some(file => file.path.includes('notes.md')), false)
  for (const summary of facts.betaSummaries) {
    assert.equal(summary.files.some(file => file.path.includes('alpha')), false)
  }
  assert.equal(facts.betaSummaries[0]?.cwd, facts.betaPath)
  assert.equal(facts.betaSummaries[1]?.cwd, facts.betaSubPath)
  assert.equal(facts.betaSummaries[0]?.files[0]?.added, 1)
})

test('workspace-changes：摘要与 diff 按 (sessionId, seq) 寻址，换个会话 id 取不到别人的内容', async () => {
  const alphaSession = SessionId(facts.alphaSession)
  const betaSession = SessionId(facts.betaSession)
  const alphaSeq = facts.alphaSummaries[0]?.seq
  const betaSeq = facts.betaSummaries[1]?.seq
  assert.notEqual(alphaSeq, undefined)
  assert.notEqual(betaSeq, undefined)

  // 正确键：拿得到、内容对。
  const own = ctx.workspaceChanges.summary(alphaSession, alphaSeq ?? -1)
  assert.equal(own?.cwd, facts.alphaPath)
  const betaOwn = ctx.workspaceChanges.summary(betaSession, betaSeq ?? -1)
  assert.equal(betaOwn?.files[0]?.path, 'notes.md')

  // 跨会话：同一序号在 A 的会话下要么不存在，要么只能是 A 自己那份（序号每个
  // 会话日志各自计数，撞号正常），绝不能返回 B 的摘要或其 beta/sub 内容。
  const leaked = ctx.workspaceChanges.summary(alphaSession, betaSeq ?? -1)
  assert.ok(leaked === undefined || leaked.cwd === facts.alphaPath)
  const leakedDiff = await ctx.workspaceChanges.diff(alphaSession, betaSeq ?? -1, 0, new AbortController().signal)
  assert.equal(leakedDiff === undefined || !JSON.stringify(leakedDiff).includes('notes.md'), true)
  assert.equal(facts.crossLookupLeaks, false)

  // diff 是正确的两侧：turn 开始时不存在、结束时存在，内容只含 alpha。
  const diff = facts.alphaDiff
  assert.equal(diff.kind, 'text')
  if (diff.kind !== 'text') return
  assert.equal(diff.before, false)
  assert.equal(diff.after, true)
  const plus = diff.hunks.flatMap(hunk => hunk.lines).filter(line => line.startsWith('+'))
  assert.equal(plus.every(line => line.includes('alpha line')), true)
  assert.equal(JSON.stringify(diff).includes('beta line'), false)
})

test('workspace：attachSession 按 header cwd 校验，跨 workspace 挂载被拒', async () => {
  const alpha = ctx.workspaceRegistry.list().find(workspace => String(workspace.id) === facts.alphaWorkspaceId)
  assert.notEqual(alpha, undefined)
  assert.deepEqual(alpha?.sessionIds.map(String), [facts.alphaSession])
  assert.equal(facts.alphaAccounts[0], true)
  assert.equal(facts.alphaAccounts[1], false)
  assert.equal(facts.betaAccounts[0], false)
  assert.equal(facts.betaAccounts[1], true)
  assert.match(facts.attachMismatch, /its cwd resolves to/)

  // 再拒一次，确认不是"只在启动时校验一次"。
  await assert.rejects(
    alpha?.attachSession(SessionId(facts.betaSession)) ?? Promise.resolve(),
    /its cwd resolves to/,
  )
  assert.deepEqual(alpha?.sessionIds.map(String), [facts.alphaSession])
})
