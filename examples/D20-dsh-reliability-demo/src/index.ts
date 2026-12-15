/**
 * dsh-reliability-demo —— 三条可靠性策略的场景化，全部离线。
 *
 *   S1 llm-retry：脚本化适配器注入 2 次可重试失败 + 1 次成功，
 *      断言重试次数、退避序列（5ms → 10ms）、最终结果与 turn 收尾；
 *   S1b 同一策略遇到 4xx：HTTP_400 不在 retryableCodes 里 → 一次都不重试；
 *   S2 tool-call-timeout-policy：会挂住的工具声明 timeoutMs，策略的超时把它取消，
 *      工具收到 abort，模型看到 TOOL_TIMEOUT，turn 继续走完第 2 个 step；
 *   S3 compaction 三 provider：basic / image-offload / tool-result-pruner 各跑
 *      一组输入，用同一个 token-meter 口径给出"压缩前后 token 数 / 条目数"。
 *
 * 装配全部来自 cordis.patch.yml（boot() 加载）；模型侧只有自写的脚本化适配器，
 * 不需要 LLM_API_KEY。Node 与 Bun 双运行时：除首行 runtime 标识外输出逐行一致。
 *
 * 出题意图：三条可靠性策略各打中一次故障序列，验收断言落在会话日志与 token-meter
 *   上——学习者要看到的是「策略被触发过、且数字可对照」，而不是插件挂上了没有演。
 * 知识点锚点：[K6]（编号见 README「0 知识点清单」）
 */
import { bootHarness, runtimeLabel } from './harness.ts'
import { probe } from './seam.ts'
import {
  expectNoRetryFor4xx,
  expectRetryWorked,
  runNonRetryableScenario,
  runRetryScenario,
} from './scenarios/retry.ts'
import { expectTimeoutWorked, runTimeoutScenario } from './scenarios/timeout.ts'
import {
  expectBasicWorked,
  expectImageOffloadWorked,
  expectPrunerWorked,
  runBasicScenario,
  runImageOffloadScenario,
  runPrunerScenario,
} from './scenarios/compaction.ts'

console.log(`runtime = ${runtimeLabel()}`)
const ctx = await bootHarness()
console.log(`装配完成：providers=${ctx.llm.listProviders().map(provider => provider.id).join(',')}`)

// ── S1：llm-retry —— 2 次可重试失败 + 1 次成功 ────────────────────────────
console.log('\n=== S1 llm-retry：2 次可重试失败 + 1 次成功 ===')
const retry = await runRetryScenario(ctx)
console.log(`失败码序列：${retry.failureCodes.join(' → ')}`)
console.log(`llm/retry × ${retry.retryEvents}，退避：${retry.backoffMs.join('ms → ')}ms`)
console.log(`llm/retry-started × ${retry.retryStarted}`)
console.log(`最终回答：${retry.finalText}`)
console.log(`turn/end = ${retry.turnEnd}`)
expectRetryWorked(retry)

// ── S1b：同一策略遇到 4xx —— 不重试 ───────────────────────────────────────
console.log('\n=== S1b llm-retry：HTTP_400（不可重试）===')
const noRetry = await runNonRetryableScenario(ctx)
console.log(`llm/retry × ${noRetry.retryEvents}`)
console.log(`turn/end = ${noRetry.turnEnd}`)
expectNoRetryFor4xx(noRetry)

// ── S2：tool-call-timeout-policy —— 协作式取消，turn 继续 ──────────────────
console.log('\n=== S2 tool-call-timeout-policy：超时取消工具调用 ===')
const timeout = await runTimeoutScenario(ctx)
// 只打印"是否收到 abort"与声明预算：实测毫秒数会抖动，不适合做双运行时逐行对照。
console.log(`工具收到 abort：${timeout.toolSawAbort}（声明预算 ${timeout.declaredTimeoutMs}ms）`)
console.log(`tool/result 错误码：${timeout.toolErrorCode}`)
console.log(`模型可见结果：${timeout.toolResultText}`)
console.log(`step 数：${timeout.steps}，turn/end = ${timeout.turnEnd}`)
console.log(`最终回答：${timeout.finalText}`)
expectTimeoutWorked(timeout)

// ── S3a：tool-result-pruner ────────────────────────────────────────────────
console.log('\n=== S3a compaction-tool-result-pruner：只裁 tool-result ===')
const pruner = await runPrunerScenario(ctx)
console.log(`token：${pruner.tokensBefore} → ${pruner.tokensAfter}（-${pruner.tokensSaved}）`)
console.log(`surface 条目：${pruner.nodesBefore} → ${pruner.nodesAfter}；其它节点未动：${pruner.otherMessagesUntouched}`)
console.log(`被裁的条目：${pruner.prunedEntries} 条，单条 tool-result 字符 ${pruner.charsBefore} → ${pruner.charsAfter}（head+marker+tail）`)
console.log(`compaction/prune × ${pruner.pruneEvents}`)
expectPrunerWorked(pruner)

// ── S3b：image-offload ─────────────────────────────────────────────────────
console.log('\n=== S3b compaction-image-offload：外置最旧的图片 ===')
const image = await runImageOffloadScenario(ctx)
console.log(`token：${image.tokensBefore} → ${image.tokensAfter}（-${image.tokensSaved}）`)
console.log(`被外置的 user 消息自身：${image.nodeTokensBefore} → ${image.nodeTokensAfter} token`)
console.log(`image/offload：${image.offloadedTargets} 个节点 / ${image.offloadedOccurrences} 个图片出现位置`)
console.log(`surface 条目：${image.nodesBefore} → ${image.nodesAfter}（只多一条 assistant 消息）`)
expectImageOffloadWorked(image)

// ── S3c：compaction-basic ──────────────────────────────────────────────────
console.log('\n=== S3c compaction-basic：摘要替换一段历史 ===')
const basic = await runBasicScenario(ctx)
console.log(`token：${basic.tokensBefore} → ${basic.tokensAfter}（-${basic.tokensSaved}）`)
console.log(`surface 条目：${basic.nodesBefore} → ${basic.nodesAfter}（阴影 ${basic.shadowedNodes} 条）`)
console.log(`compaction/start=${basic.bracket.start} summary=${basic.bracket.summary} end=${basic.bracket.end}`)
console.log(`checkpoint 源：${basic.checkpointSource}；摘要首行：${basic.summaryText.split('\n')[0]}`)
expectBasicWorked(basic)

console.log(`\n工具现场：hang_tool 调用 ${probe.hangCalls} 次`)
await ctx.fiber.dispose()
console.log('\nRELIABILITY_OK')
