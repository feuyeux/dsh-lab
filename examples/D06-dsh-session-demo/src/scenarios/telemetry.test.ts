/**
 * telemetry.test.ts —— S8 的硬验收（TODO §3 `12`/`13`：`session-telemetry` 后端）。
 *
 * 一个真实 turn（脚本化适配器，离线），一个真实装配：内存后端在 patch 清单里，
 * 协调器在装配期上线。断言：
 *   - ledger 记录数 = 该会话的权威事件数 = 17，且顺序与日志一致；
 *   - 每条 ledger 的记录字段齐全（channel/time/severity/attributes/sourceEvent/body），
 *     attributes 与 sourceEvent 自洽（session.id / format_version / event.type / event.seq）；
 *   - `tool/result` 的严重级别是捕获时预映射的 `info`；
 *   - dispose 补一条 ops `shutdown` 标记（不带 sourceEvent）；
 *   - `sessions.flush()` 触发后端 `flush()`，整树 dispose 触发恰好一次 `shutdown()`。
 *
 * 反向验证过：把 `MIN_LEDGER_RECORDS` 调成 99、或让后端 `emit()` 只收 `turn/start`，
 * 对应断言立刻变红。
 *
 * @module dsh-session-demo/scenarios/telemetry.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bootHarness } from '../harness.ts'
import { MIN_LEDGER_RECORDS, runTelemetryScenario, type TelemetryReport } from './telemetry.ts'

test('验收2 session-telemetry：一个 turn 出 17 条 ledger 记录 + 1 条 ops shutdown，字段齐全', async () => {
  const ctx = await bootHarness()
  let report: TelemetryReport | undefined
  try {
    report = await runTelemetryScenario(ctx, { print: false })
  } finally {
    await ctx.fiber.dispose()
  }
  assert.ok(report !== undefined)

  assert.equal(report.ledgerCount, report.sessionEventCount)
  assert.equal(report.ledgerCount, 17)
  assert.ok(report.ledgerCount >= MIN_LEDGER_RECORDS)
  assert.equal(report.fieldsComplete, true)
  assert.equal(report.toolResultSeverity, 'info')
  assert.equal(report.opsCount, 1)
  assert.equal(report.flushHints >= 1, true)
  assert.deepEqual(report.severities.filter(severity => severity === 'error'), [])
  assert.deepEqual(report.types.includes('tool/result'), true)
  // 整树 dispose 之后，协调器 await 过后端的 shutdown()。
  assert.equal(report.backend.shutdowns, 1)
})
