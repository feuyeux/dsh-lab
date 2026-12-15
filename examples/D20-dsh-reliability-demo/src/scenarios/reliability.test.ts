/**
 * reliability.test.ts —— D20 的四条硬验收（TODO §2 的 28 号）。
 *
 * 四条验收都跑"真实装配 + 真实 agent turn"，唯一被替换的是模型侧
 * （脚本化适配器）。测试名以「验收N」开头，README 的验收表按这个名字回指：
 *   验收1  llm-retry：2 次可重试错误 + 1 次成功（次数 / 退避序列 / 最终结果）；
 *   验收1b 同一策略遇到 HTTP_400：一次都不重试，turn 以 error 收尾；
 *   验收2  tool-call-timeout-policy：工具收到 abort、结果被替换成 TOOL_TIMEOUT、
 *          turn 继续走完后续 step 且不失败；
 *   验收3  compaction 三 provider：同一 token-meter 口径下压缩前后的
 *          token 数 / 条目数，以及三者"动了什么"的差异。
 *
 * 反向验证过四次变红（README §6.1 逐条记了失败文案）：把 `RETRY_POLICY.retryableCodes` 里的 RATE_LIMIT 去掉、
 * 把 `HANG_TIMEOUT_MS` 改大超过测试等待、把 pruner 的 thresholdChars 调大，
 * 对应断言各自失败（详见 README §6）。
 *
 * @module dsh-lab/d20/reliability.test
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { bootHarness } from '../harness.ts'
import { EXPECTED_BACKOFF_MS } from '../plugins/scripted-adapter.ts'
import {
  expectNoRetryFor4xx,
  expectRetryWorked,
  runNonRetryableScenario,
  runRetryScenario,
} from './retry.ts'
import { expectTimeoutWorked, runTimeoutScenario } from './timeout.ts'
import {
  expectBasicWorked,
  expectImageOffloadWorked,
  expectPrunerWorked,
  runBasicScenario,
  runImageOffloadScenario,
  runPrunerScenario,
} from './compaction.ts'

const ctx = await bootHarness()

after(async () => {
  await ctx.fiber.dispose()
})

test('验收1 llm-retry：2 次可重试失败 + 1 次成功（次数 / 退避 / 最终结果）', async () => {
  const report = await runRetryScenario(ctx)
  expectRetryWorked(report)
  // 再钉一遍关键数字，避免断言助手本身被改坏时静默通过。
  assert.equal(report.retryEvents, 2)
  assert.deepEqual(report.backoffMs, [...EXPECTED_BACKOFF_MS])
  assert.equal(report.turnEnd, 'completed')
})

test('验收1b llm-retry：HTTP_400 不可重试（0 次退避，turn error）', async () => {
  const report = await runNonRetryableScenario(ctx)
  expectNoRetryFor4xx(report)
  assert.equal(report.retryEvents, 0)
  assert.equal(report.retryStarted, 0)
})

test('验收2 tool-call-timeout-policy：工具收到 abort，turn 继续且不失败', async () => {
  const report = await runTimeoutScenario(ctx)
  expectTimeoutWorked(report)
  assert.equal(report.toolSawAbort, true)
  assert.equal(report.toolErrorCode, 'TOOL_TIMEOUT')
  assert.equal(report.turnEnd, 'completed')
  assert.equal(report.steps, 2)
})

test('验收3a compaction-tool-result-pruner：只裁 tool-result，条目数不变', async () => {
  const report = await runPrunerScenario(ctx)
  expectPrunerWorked(report)
  assert.equal(report.prunedEntries, 1)
  assert.equal(report.nodesAfter, report.nodesBefore)
  assert.ok(report.charsAfter < report.charsBefore)
})

test('验收3b compaction-image-offload：外置图片，按占位文本计价', async () => {
  const report = await runImageOffloadScenario(ctx)
  expectImageOffloadWorked(report)
  assert.equal(report.offloadedOccurrences, 2)
  assert.equal(report.allImagesOffloaded, true)
  assert.ok(report.nodeTokensAfter < report.nodeTokensBefore)
})

test('验收3c compaction-basic：摘要替换一段历史，落 checkpoint', async () => {
  const report = await runBasicScenario(ctx)
  expectBasicWorked(report)
  assert.deepEqual(report.bracket, { start: 1, summary: 1, end: 1 })
  assert.equal(report.checkpointSource, true)
  assert.ok(report.nodesAfter < report.nodesBefore)
})
