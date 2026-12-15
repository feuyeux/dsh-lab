/**
 * 场景 1：llm-retry —— 失败序列、退避序列、最终结果，以及"不可重试就不重试"。
 *
 * 观察点全部来自会话日志（`llm/retry` / `llm/retry-started` / `assistant/message`
 * / `turn/end`），不看插件内部状态：重试策略的唯一可观测痕迹就是它写的事件。
 *
 * 出题意图：让「重试」这件事只剩下两件可断言的产物——**次数**与**退避序列**，
 *   加上一个不可重试的反例。策略没有配置、决定权在路由，所以断言只能落在日志上。
 * 知识点锚点：[K3] [K4]（编号见 README「0 知识点清单」）
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-llm-retry'
import { assert, captureSession, createAgent, userMessage } from '../harness.ts'
import { EXPECTED_BACKOFF_MS } from '../plugins/scripted-adapter.ts'

/** 一次重试序列的现场。 */
export interface RetryReport {
  /** `llm/retry` 事件数 = 实际安排的退避次数。 */
  retryEvents: number
  /** 每次退避的 `delayMs`（ms）。 */
  backoffMs: number[]
  /** 每次失败的 code（按发生顺序）。 */
  failureCodes: string[]
  /** `llm/retry-started` 事件数：真正重新发起请求的次数。 */
  retryStarted: number
  /** 最终 assistant 文本（最后一次 assistant/message）。 */
  finalText: string
  /** `turn/end` 的 reason.kind。 */
  turnEnd: string
  /** `llm/retry` 事件的原始记录，便于打印。 */
  events: SessionEvent[]
}

function assistantText(event: SessionEvent): string {
  if (event.type !== 'assistant/message') return ''
  return event.data.message.content
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function turnEndKind(events: readonly SessionEvent[]): string {
  const end = events.findLast(event => event.type === 'turn/end')
  return end === undefined ? '(missing)' : end.data.reason.kind
}

// [K4] 重试的唯一可观测痕迹是会话日志：llm/retry（退避前落，durable）、
// llm/retry-started（等待结束再落）、assistant/message、turn/end——
// 插件的内部状态一律不看，所以这套断言换一份实现也照样成立。
async function runTurn(ctx: Context, tag: string, model: string): Promise<RetryReport> {
  const handle = await createAgent(ctx, tag, model)
  const { events, off } = captureSession(ctx, handle.agent)
  try {
    handle.agent.followup(userMessage('跑一次会失败的请求，看看策略怎么处理。'))
    await handle.agent.whenIdle()
  } finally {
    off()
  }
  await handle.dispose()

  const retryEvents = events.filter(event => event.type === 'llm/retry')
  const texts = events.map(assistantText).filter(text => text.length > 0)
  return {
    retryEvents: retryEvents.length,
    backoffMs: retryEvents.map(event => event.data.delayMs),
    failureCodes: retryEvents.map(event => event.data.failure.code),
    retryStarted: events.filter(event => event.type === 'llm/retry-started').length,
    finalText: texts.at(-1) ?? '',
    turnEnd: turnEndKind(events),
    events,
  }
}

/** 2 次可重试失败 + 1 次成功：断言次数、退避序列、最终结果。 */
export async function runRetryScenario(ctx: Context): Promise<RetryReport> {
  return runTurn(ctx, 'retry', 'retry-ok')
}

/** 4xx 类失败：断言**一次都没有**重试，turn 以 error 收尾。 */
export async function runNonRetryableScenario(ctx: Context): Promise<RetryReport> {
  return runTurn(ctx, 'no-retry', 'retry-4xx')
}

/** `start` 与测试共用的断言（改坏一处就会红）。 */
export function expectRetryWorked(report: RetryReport): void {
  assert(report.retryEvents === 2, `可重试失败应安排 2 次重试，实际 ${report.retryEvents}`)
  assert(report.retryStarted === 2, `应有 2 次 llm/retry-started，实际 ${report.retryStarted}`)
  assert(
    report.failureCodes.join(',') === 'RATE_LIMIT,TIMEOUT',
    `失败码序列应为 RATE_LIMIT,TIMEOUT，实际 ${report.failureCodes.join(',')}`,
  )
  assert(
    report.backoffMs.join(',') === EXPECTED_BACKOFF_MS.join(','),
    `退避序列应为 ${EXPECTED_BACKOFF_MS.join(',')}ms，实际 ${report.backoffMs.join(',')}`,
  )
  assert(report.finalText.includes('第 3 次尝试成功'), `最终回答不符：${report.finalText}`)
  assert(report.turnEnd === 'completed', `第 3 次成功后 turn 应正常完成，实际 ${report.turnEnd}`)
}

// [K3] 不可重试的失败码一次都不重试：HTTP_400 不在 retryableCodes 里，
// 策略让给下游，错误照旧上浮——turn/end 仍是 error，失败码仍是 HTTP_400。
export function expectNoRetryFor4xx(report: RetryReport): void {
  assert(report.retryEvents === 0, `HTTP_400 不应触发重试，实际 ${report.retryEvents} 次`)
  assert(report.retryStarted === 0, 'HTTP_400 不应出现 llm/retry-started')
  assert(report.turnEnd === 'error', `HTTP_400 应让 turn 以 error 收尾，实际 ${report.turnEnd}`)
  const end = report.events.findLast(event => event.type === 'turn/end')
  const code = end !== undefined && end.data.reason.kind === 'error' ? end.data.reason.error.code : '(none)'
  assert(code === 'HTTP_400', `turn/end 应保留失败码 HTTP_400，实际 ${code}`)
}
