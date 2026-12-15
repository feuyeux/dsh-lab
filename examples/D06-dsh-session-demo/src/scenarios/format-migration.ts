/**
 * 场景 S7：会话格式迁移链 v0 → v1 → v2 → v3 → v4。
 *
 * 三件事，全部离线：
 *   1. 逐级跑：拿 `fixtures/session-v0.jsonl`（v0 物理日志样本），一级一级调
 *      `SessionFormatMigration`，打印每级的 header.version 与事件数变化；
 *   2. 交叉校验：同一条链的官方「一次编排」（`createSessionFormatCatalogWithChildren([])`）
 *      必须得到逐条相同的 v4 事件流；
 *   3. 落盘验证：把样本按后端的代际命名放进 `<root>/_no-cwd/<id>/session.jsonl`，
 *      让**当前 session 服务**自己打开它——`ctx.sessionQuery.readSession()` 读出 17 条 v4
 *      事件；随后一次写访问把迁移结果发布成 `session.v4.jsonl`，v0 原件字节不动。
 *
 * 样本 header 刻意不写 `cwd`：后端按 header 的 cwd 决定项目目录（`_no-cwd`），
 * 去掉 cwd 后样本落在固定的 `_no-cwd/` 目录里，不依赖运行者的主目录或仓库路径。
 *
 * 出题意图：让学习者亲眼看到「迁移只读原件」——读访问在内存里迁，写访问才发布后继代；
 *   每一代是不可变文件，旧代留着做回滚与审计。
 * 知识点锚点：[K10] 迁移只读原件：读访问在内存迁，写访问才发布后继代
 *
 * @module dsh-session-demo/scenarios/format-migration
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { assert, ROOT, SESSIONS_ROOT, type ScenarioOptions } from '../harness.ts'
import {
  parseSessionRows,
  restoreOnce,
  typeHistogram,
  validateCurrentArtifact,
  walkMigrationChain,
  type ChainWalk,
} from '../session-format-chain.ts'

/** 样本路径（示例目录内，不读用户主目录）。 */
export const FIXTURE = join(ROOT, 'fixtures', 'session-v0.jsonl')

/** 场景观察结果，供测试直接断言。 */
export interface FormatMigrationReport {
  readonly fixture: string
  /** 样本行数（含 header 行）。 */
  readonly fixtureLines: number
  /** 逐级迁移结果。 */
  readonly walk: ChainWalk
  /** 官方一次编排与逐级跑的事件流是否逐条相同。 */
  readonly onceMatchesWalk: boolean
  /** 逐级迁移后的 v4 事件类型序列（`type:seq`）。 */
  readonly eventKeys: readonly string[]
  /** 当前 session 服务读出的 header.version。 */
  readonly serviceHeaderVersion: number
  /** 当前 session 服务读出的事件数。 */
  readonly serviceEventCount: number
  /** 读访问时的格式状态（历史代际 ⇒ `migration-required`）。 */
  readonly formatStatusBefore: string | undefined
  /** 写访问后的格式状态（已发布后继代 ⇒ `current`）。 */
  readonly formatStatusAfter: string | undefined
  /** 写访问后出现的物理文件名。 */
  readonly publications: readonly string[]
  /** v0 原件在写访问后是否逐字节未变。 */
  readonly sourceUntouched: boolean
  /** 样本在 `.dsh-home` 里的落点（相对示例根）。 */
  readonly stagedAt: string
}

/**
 * 跑完整个场景并打印。
 * @param ctx - 已装配的 context（需要 `sessionPersistence` 与 `sessionQuery`）。
 * @param options - `print: false` 时只跑不打印（测试里用）。
 * @returns 观察结果。
 */
export async function runFormatMigrationScenario(
  ctx: Context,
  options: ScenarioOptions = {},
): Promise<FormatMigrationReport> {
  const say = options.print === false ? (): void => {} : console.log
  say('\n=== S7 会话格式迁移链 v0 → v4 ===')
  const text = readFileSync(FIXTURE, 'utf8')
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  const { header, rows } = parseSessionRows(text)
  const fixtureId = String((header as { id?: unknown }).id)
  say(`样本：${relative(ROOT, FIXTURE)}（${lines.length} 行 = 1 条 header + ${rows.length} 条事件）`)
  say(`header.version = ${(header as { version?: number }).version}（disk 上的 v0 代际文件名是 session.jsonl）`)

  // ── 1. 逐级跑迁移 ────────────────────────────────────────────────────────
  const walk = walkMigrationChain(header, rows)
  say(`物理解码：v${walk.storedVersion} → 事件 ${walk.sourceEventCount} 条，继承前缀 ${walk.inheritedEventCount}`)
  for (const level of walk.levels) {
    const delta = level.eventsAfter - level.eventsBefore
    const sign = delta === 0 ? '±0' : delta > 0 ? `+${delta}` : `${delta}`
    say(
      `v${level.from} → v${level.to}：header.version=${level.headerVersion}，`
      + `事件 ${level.eventsBefore} → ${level.eventsAfter}（${sign}）；${level.typesAfter.join(', ')}`,
    )
  }
  validateCurrentArtifact(walk.artifact)
  say(`当前格式校验通过：v${walk.artifact.header.version}，事件 ${walk.artifact.events.length} 条`)

  // ── 2. 官方一次编排的交叉校验 ────────────────────────────────────────────
  const once = restoreOnce(header, rows)
  const onceMatchesWalk = JSON.stringify(once.events) === JSON.stringify(walk.artifact.events)
    && JSON.stringify(once.header) === JSON.stringify(walk.artifact.header)
  say(`官方一次编排（createRestore）与逐级跑逐条相同：${onceMatchesWalk}`)
  assert(onceMatchesWalk, '逐级跑的 v4 事件流必须与官方一次编排完全相同')

  const eventKeys = walk.artifact.events.map(event => `${event.type}:${event.seq}`)
  assert(walk.artifact.header.version === walk.currentVersion, '迁移终点必须是当前格式版本')
  assert(!walk.artifact.events.some(event => event.type === 'assistant/chunk'), 'v2 起不再有顶层 assistant/chunk 事件')
  assert(once.events.length === walk.artifact.events.length, '两条路径的事件数必须一致')

  // ── 3. 让当前 session 服务自己打开它 ─────────────────────────────────────
  // 后端按 header.cwd 决定项目目录；样本没有 cwd ⇒ 固定落在 _no-cwd/。
  const sessionDir = join(SESSIONS_ROOT, '_no-cwd', fixtureId)
  rmSync(sessionDir, { recursive: true, force: true })
  mkdirSync(sessionDir, { recursive: true })
  const sourcePath = join(sessionDir, 'session.jsonl')
  writeFileSync(sourcePath, text)
  const stagedAt = relative(ROOT, sourcePath)
  say(`样本落盘：${stagedAt}（v0 代际名 = session.jsonl）`)

  const before = await ctx.sessionPersistence.stat(SessionId(fixtureId))
  if (before === undefined) throw new Error('断言失败：后端应当发现刚落盘的 v0 会话')
  const located = before.location?.path === undefined ? '(无)' : relative(ROOT, before.location.path)
  say(`读访问前：formatStatus=${before.formatStatus ?? '(无)'}，location=${located}`)
  assert(before.formatStatus === 'migration-required', 'v0 代际应当被分类为 migration-required')

  const snapshot = await ctx.sessionQuery.readSession(SessionId(fixtureId))
  const served = snapshot.events.map(event => `${event.type}:${event.seq}`)
  say(`sessionQuery.readSession：header.version=${snapshot.session.version}，事件 ${snapshot.events.length} 条`)
  say(`类型分布：${typeHistogram(snapshot.events).join(', ')}`)
  assert(snapshot.session.version === walk.currentVersion, '服务读出的 header 必须是当前版本')
  assert(JSON.stringify(served) === JSON.stringify(eventKeys), '服务读出的事件序列必须与逐级迁移结果一致')

  const toolResult = snapshot.events.find(event => event.type === 'tool/result')
  if (toolResult === undefined) throw new Error('断言失败：样本应当迁移出一条 tool/result')
  const toolMessage = (toolResult.data as { message?: { role?: string; toolCallId?: string } }).message
  say(`tool/result 已升为 v4 一等工具角色：role=${toolMessage?.role} toolCallId=${toolMessage?.toolCallId}`)
  assert(toolMessage?.role === 'tool' && toolMessage.toolCallId === 'v0-call-1', 'v4 的 tool/result 必须是一等 tool 角色消息')

  const systemMessage = snapshot.events.find(event => event.type === 'system/message')
  if (systemMessage === undefined) throw new Error('断言失败：v2→v3 应当补出 system/message 头')
  say(`system/message 由 v2→v3 补出：id=${(systemMessage.data as { message: { id: string } }).message.id.slice(0, 24)}…`)

  const surface = await ctx.sessionQuery.readSurface(SessionId(fixtureId))
  say(`模型可见历史：${surface.events.length} 个节点（${typeHistogram(surface.events).join(', ')}）`)
  assert(surface.events.length > 0, '迁移后的会话可见历史不应为空')

  // ── 4. 写访问把迁移结果发布成后继代 ──────────────────────────────────────
  // [K10] 迁移只读原件：读访问（stat / readSession）只在内存里迁，不动磁盘；
  // 写访问（open(..., 'write')）才把迁移结果发布成 session.v4.jsonl，v0 原件逐字节不变。
  const writer = await ctx.sessionPersistence.open(SessionId(fixtureId), 'write')
  await writer.close()
  const after = await ctx.sessionPersistence.stat(SessionId(fixtureId))
  if (after === undefined) throw new Error('断言失败：写访问后会话仍应可见')
  const publications = ['session.jsonl', 'session.lock', 'session.v4.jsonl']
    .filter(name => existsSync(join(sessionDir, name)))
  const sourceUntouched = readFileSync(sourcePath, 'utf8') === text
  say(`写访问后：formatStatus=${after.formatStatus ?? '(无)'}，目录内文件 ${publications.join(', ')}`)
  say(`v0 原件未被改写：${sourceUntouched}`)
  assert(after.formatStatus === 'current', '写访问应当把后继代发布成当前代')
  assert(sourceUntouched, '迁移只读原件：v0 文件必须逐字节不变')
  assert(publications.includes('session.v4.jsonl'), '写访问应当产出 session.v4.jsonl')

  return {
    fixture: relative(ROOT, FIXTURE),
    fixtureLines: lines.length,
    walk,
    onceMatchesWalk,
    eventKeys,
    serviceHeaderVersion: snapshot.session.version,
    serviceEventCount: snapshot.events.length,
    formatStatusBefore: before.formatStatus,
    formatStatusAfter: after.formatStatus,
    publications,
    sourceUntouched,
    stagedAt,
  }
}
