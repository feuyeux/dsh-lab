/**
 * format-migration.test.ts —— S7 的两条硬验收（TODO §3 `12`/`13`：会话格式迁移链）。
 *
 *   验收1  纯函数：v0 样本逐级跑到 v4，每级的 header.version 与事件数固定为
 *          26 → 26 → 16 → 17 → 17，且与官方「一次编排」逐条相同；
 *   验收1b 服务层：把样本按代际名落盘，`ctx.sessionQuery`（当前 session 服务）
 *          自己把它打开成 17 条 v4 事件；写访问才发布 `session.v4.jsonl`，
 *          v0 原件逐字节不变。
 *
 * 反向验证过：把样本里第 2 个 turn 的两条 assistant/chunk 删掉，验收1 的事件数
 * 断言立刻变红；把 `createSessionFormatV3ToV4([])` 换成未绑定子会话事实的
 * `sessionFormatV3ToV4`，v3→v4 直接 refuse（README §9 有记录）。
 *
 * @module dsh-session-demo/scenarios/format-migration.test
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { bootHarness } from '../harness.ts'
import {
  parseSessionRows,
  restoreOnce,
  validateCurrentArtifact,
  walkMigrationChain,
} from '../session-format-chain.ts'
import { FIXTURE, runFormatMigrationScenario } from './format-migration.ts'

test('验收1 迁移链 v0→v1→v2→v3→v4：每级版本号与事件数 26 → 26 → 16 → 17 → 17', () => {
  const { header, rows } = parseSessionRows(readFileSync(FIXTURE, 'utf8'))
  const walk = walkMigrationChain(header, rows)

  assert.equal(walk.storedVersion, 0)
  assert.equal(walk.currentVersion, 4)
  assert.equal(walk.sourceRows, 26)
  assert.equal(walk.sourceEventCount, 26)
  assert.deepEqual(
    walk.levels.map(level => [level.from, level.to, level.headerVersion, level.eventsBefore, level.eventsAfter]),
    [[0, 1, 1, 26, 26], [1, 2, 2, 26, 16], [2, 3, 3, 16, 17], [3, 4, 4, 17, 17]],
  )
  // v1→v2 把 10 条顶层 assistant/chunk 折进 2 条 assistant/message 的 stream。
  assert.equal(walk.levels[1]?.typesAfter.includes('assistant/chunk×10'), false)
  // v2→v3 补出唯一的 system/message 头。
  assert.equal(walk.levels[2]?.typesAfter.filter(type => type.startsWith('system/message')).length, 1)

  const artifact = validateCurrentArtifact(walk.artifact)
  assert.equal(artifact.header.version, 4)
  assert.equal(artifact.events.length, 17)
  assert.equal(artifact.events.some(event => event.type === 'assistant/chunk'), false)

  const toolResult = artifact.events.find(event => event.type === 'tool/result')
  assert.ok(toolResult !== undefined)
  const message = (toolResult.data as { message: { role: string; toolCallId: string } }).message
  assert.equal(message.role, 'tool')
  assert.equal(message.toolCallId, 'v0-call-1')

  // 官方「一次编排」必须与逐级跑逐条一致（同一批相邻迁移、同一批校验器）。
  const once = restoreOnce(header, rows)
  assert.deepEqual(once.header, artifact.header)
  assert.deepEqual(once.events, artifact.events)
})

test('验收1b 当前 session 服务打开 v0 样本：读 17 条 v4 事件，写访问才发布 session.v4.jsonl', async () => {
  const ctx = await bootHarness()
  try {
    const report = await runFormatMigrationScenario(ctx, { print: false })
    assert.equal(report.onceMatchesWalk, true)
    assert.equal(report.serviceHeaderVersion, 4)
    assert.equal(report.serviceEventCount, 17)
    assert.equal(report.formatStatusBefore, 'migration-required')
    assert.equal(report.formatStatusAfter, 'current')
    assert.equal(report.publications.includes('session.v4.jsonl'), true)
    assert.equal(report.sourceUntouched, true)
    assert.deepEqual(report.eventKeys, [
      'turn/start:0', 'step/start:1', 'system/message:2', 'user/message:3', 'request/header:4',
      'assistant/message:5', 'tool/call:6', 'tool/result:7', 'step/end:8', 'turn/end:9',
      'turn/start:10', 'step/start:11', 'user/message:12', 'request/header:13',
      'assistant/message:14', 'step/end:15', 'turn/end:16',
    ])
  } finally {
    await ctx.fiber.dispose()
  }
})
