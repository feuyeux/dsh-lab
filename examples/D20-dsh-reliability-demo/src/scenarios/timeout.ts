/**
 * 场景 2：tool-call-timeout-policy —— 协作式取消，turn 继续。
 *
 * 策略是 `tools/execute` 上的一个包装器（不是"杀掉工具"）：它读工具声明的
 * `timeoutMs`，用 `dsh-timeout` 的 `deadline()` 给 `exec.signal` 套一层，然后
 * await 工具自己收敛；只有**自己这一层** deadline 赢时才把结果换成 TOOL_TIMEOUT。
 * 所以本场景要同时证明三件事：
 *   1. 工具真的收到了 abort（`exec.signal.aborted` → probe）；
 *   2. 模型看到的结果被替换成 `TOOL_TIMEOUT`（tool/result 的 error.code）；
 *   3. turn 没有因此失败：后续 step 正常跑完，`turn/end` 是 completed。
 *
 * 出题意图：协作式取消要证三件事才站得住——工具**真的**收到 abort、模型看到的结果
 *   被替换成 TOOL_TIMEOUT、turn 继续走完。三件事分别落在工具现场、tool/result 与
 *   step 计数上，互不替代。
 * 知识点锚点：[K9]（编号见 README「0 知识点清单」）
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { assert, captureSession, createAgent, userMessage } from '../harness.ts'
import { probe } from '../seam.ts'
import { HANG_TIMEOUT_MS } from '../plugins/reliability-tools.ts'

/** 一次超时场景的现场。 */
export interface TimeoutReport {
  /** 工具是否观察到 `exec.signal.aborted`。 */
  toolSawAbort: boolean
  /** 从进入到观察到 abort 的毫秒数。 */
  abortAfterMs: number
  /** 工具声明的预算（ms），与 tool/result 文案里的数字对照。 */
  declaredTimeoutMs: number
  /** tool/result 的 error.code。 */
  toolErrorCode: string
  /** tool/result 的模型可见文本。 */
  toolResultText: string
  /** 本 turn 的 step 数。 */
  steps: number
  /** `turn/end` 的 reason.kind。 */
  turnEnd: string
  /** 最终 assistant 文本。 */
  finalText: string
  events: SessionEvent[]
}

function blocksText(event: Extract<SessionEvent, { type: 'tool/result' | 'assistant/message' }>): string {
  return event.data.message.content
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** 跑一个"模型先调会挂住的工具、再给回答"的 turn。 */
export async function runTimeoutScenario(ctx: Context): Promise<TimeoutReport> {
  const handle = await createAgent(ctx, 'timeout', 'timeout')
  const { events, off } = captureSession(ctx, handle.agent)
  try {
    handle.agent.followup(userMessage('调一个会挂住的工具，超时之后继续回答。'))
    await handle.agent.whenIdle()
  } finally {
    off()
  }
  await handle.dispose()

  const toolResult = events.find(event => event.type === 'tool/result')
  const assistantTexts = events
    .filter(event => event.type === 'assistant/message')
    .map(blocksText)
    .filter(text => text.length > 0)
  const end = events.findLast(event => event.type === 'turn/end')

  return {
    toolSawAbort: probe.hangAborted,
    abortAfterMs: probe.hangAbortAfterMs,
    declaredTimeoutMs: probe.hangTimeoutMs,
    toolErrorCode: toolResult?.type === 'tool/result' ? toolResult.data.error?.code ?? '(none)' : '(missing)',
    toolResultText: toolResult?.type === 'tool/result' ? blocksText(toolResult) : '',
    steps: events.filter(event => event.type === 'step/start').length,
    turnEnd: end === undefined ? '(missing)' : end.data.reason.kind,
    finalText: assistantTexts.at(-1) ?? '',
    events,
  }
}

/** `start` 与测试共用的断言。 */
// [K9] TOOL_TIMEOUT 既是 deadline 的分类码，也是替换结果的 error.code：
// 模型看到的是一条带预算数字的失败结果，turn 仍以 completed 收尾。
export function expectTimeoutWorked(report: TimeoutReport): void {
  assert(report.toolSawAbort, '工具必须在 timeout 后收到 abort（协作式取消）')
  assert(
    report.abortAfterMs >= 0 && report.abortAfterMs < HANG_TIMEOUT_MS + 2000,
    `abort 应发生在声明预算附近，实际 ${report.abortAfterMs}ms`,
  )
  assert(
    report.toolErrorCode === 'TOOL_TIMEOUT',
    `tool/result 的错误码应为 TOOL_TIMEOUT，实际 ${report.toolErrorCode}`,
  )
  assert(
    report.toolResultText.includes(`timed out after ${HANG_TIMEOUT_MS}ms`),
    `模型可见结果应写明预算，实际：${report.toolResultText}`,
  )
  assert(report.steps === 2, `超时后应继续走第 2 个 step，实际 ${report.steps} 个 step`)
  assert(report.turnEnd === 'completed', `turn 不应失败，实际 turn/end=${report.turnEnd}`)
  assert(report.finalText.includes('TOOL_TIMEOUT'), `最终回答应拿到超时结果，实际：${report.finalText}`)
}
