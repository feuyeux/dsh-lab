/**
 * gateway.test.ts —— 限流路径的离线断言：重试判决、退避口径、跳过分类。
 *
 * 全部是纯函数 + 合成事件，不联网、不需要 key：真实网关今天是否 429 与这些约定无关，
 * 而「什么时候能重试」「等多久」「哪一轮算被网关挡住」必须每次都成立。
 *
 * 出题意图：把「限流是第三方事实」的判决逻辑离线钉死——尤其第一条：只要首块不是
 *   错误 finish（已经有 token 发出去），就一律不许重试。
 * 知识点锚点：[K16]（编号见 README「0 知识点清单」）
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  failedTurns, isRateLimitCode, nextDelayMs, parseRetryAfter, probeRateLimited, retryableCode, retryDecision, statusOfCode,
} from './gateway.ts'
import type { GatewayProbe, RetryPolicy } from './gateway.ts'

/** 测试用策略：与默认值同形（不读环境变量，避免测试受 .env 影响）。 */
const POLICY: RetryPolicy = { attempts: 3, budgetMs: 20_000, baseDelayMs: 800, maxDelayMs: 8_000 }

/** 合成一块「错误 finish」——上游把适配器的抛出折成这种终止块。 */
function errorFinish(code: string, providerRetryAfterMs?: number): StreamChunk {
  const failure = {
    message: `anthropic-compat: HTTP ${code}`,
    code: `HTTP_${code}`,
    ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }),
  }
  return { type: 'finish', reason: { kind: 'error', failure } }
}

/** 合成一条会话事件：seq/time/type/data 四件齐全。 */
function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, time: seq, type, data } as unknown as SessionEvent
}

test('失败码分类：限流与 5xx 值得重试，鉴权与参数错不重试', () => {
  assert.equal(retryableCode('HTTP_429'), true)
  assert.equal(retryableCode('HTTP_503'), true)
  assert.equal(retryableCode('RATE_LIMIT'), true)
  assert.equal(retryableCode('HTTP_400'), false)
  assert.equal(retryableCode('AUTH'), false)
  assert.equal(isRateLimitCode('HTTP_429'), true)
  assert.equal(isRateLimitCode('HTTP_500'), false)
  assert.equal(statusOfCode('HTTP_429'), 429)
  assert.equal(statusOfCode('RATE_LIMIT'), null)
})

test('retry-after 解析：秒数与 HTTP 日期都认，垃圾值返回 null', () => {
  assert.equal(parseRetryAfter('3'), 3000)
  assert.equal(parseRetryAfter(' 0 '), 0)
  assert.equal(parseRetryAfter(null), null)
  assert.equal(parseRetryAfter(''), null)
  assert.equal(parseRetryAfter('soon'), null)
  const now = Date.parse('2026-12-08T00:00:00Z')
  assert.equal(parseRetryAfter('Mon, 08 Dec 2026 00:00:30 GMT', now), 30_000)
})

test('退避口径：指数递增、单次封顶，retry-after 优先', () => {
  assert.equal(nextDelayMs(POLICY, 1), 800)
  assert.equal(nextDelayMs(POLICY, 2), 1600)
  assert.equal(nextDelayMs(POLICY, 10), 8_000)
  assert.equal(nextDelayMs(POLICY, 1, 5_000), 5_000)
  // 端点要求的等待超过封顶值时按封顶算：有界是硬约束，超长等待由预算检查降级成跳过。
  assert.equal(nextDelayMs(POLICY, 1, 60_000), 8_000)
})

test('重试判决：首块不是错误 finish 就不重试（TTFT 只认第一段首字延迟）', () => {
  const textFirst: StreamChunk = { type: 'text-delta', index: 0, text: '好' }
  assert.deepEqual(
    retryDecision({ firstChunk: textFirst, attempt: 1, waitedMs: 0, policy: POLICY, aborted: false }),
    { action: 'forward' },
  )
  const stopFinish: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
  assert.deepEqual(
    retryDecision({ firstChunk: stopFinish, attempt: 1, waitedMs: 0, policy: POLICY, aborted: false }),
    { action: 'forward' },
  )
  assert.deepEqual(
    retryDecision({ firstChunk: undefined, attempt: 1, waitedMs: 0, policy: POLICY, aborted: false }),
    { action: 'forward' },
  )
})

test('重试判决：429 首块在尝试次数内重试，用尽预算或次数后放行', () => {
  const limited = errorFinish('429')
  assert.deepEqual(
    retryDecision({ firstChunk: limited, attempt: 1, waitedMs: 0, policy: POLICY, aborted: false }),
    { action: 'retry', waitMs: 800, code: 'HTTP_429', retryAfterMs: null },
  )
  // 第二次退避 1.6s：0.8 + 1.6 仍在 20s 预算内。
  assert.deepEqual(
    retryDecision({ firstChunk: limited, attempt: 2, waitedMs: 800, policy: POLICY, aborted: false }),
    { action: 'retry', waitMs: 1600, code: 'HTTP_429', retryAfterMs: null },
  )
  // 已是最后一次尝试：不再重试，把失败原样交回去走跳过路径。
  assert.deepEqual(
    retryDecision({ firstChunk: limited, attempt: 3, waitedMs: 2400, policy: POLICY, aborted: false }),
    { action: 'forward' },
  )
  // 预算耗尽同样放行——不拿无限等待拖住进程。
  assert.deepEqual(
    retryDecision({ firstChunk: limited, attempt: 1, waitedMs: 19_500, policy: POLICY, aborted: false }),
    { action: 'forward' },
  )
  // 调用方取消：立即放行，不再等。
  assert.deepEqual(
    retryDecision({ firstChunk: limited, attempt: 1, waitedMs: 0, policy: POLICY, aborted: true }),
    { action: 'forward' },
  )
  // 适配器若转发了 retry-after，退避以它为准。
  assert.deepEqual(
    retryDecision({ firstChunk: errorFinish('429', 1_200), attempt: 1, waitedMs: 0, policy: POLICY, aborted: false }),
    { action: 'retry', waitMs: 1_200, code: 'HTTP_429', retryAfterMs: 1_200 },
  )
  // 鉴权失败不重试：重试只会把同一个 401 再打一遍。
  assert.deepEqual(
    retryDecision({ firstChunk: errorFinish('401'), attempt: 1, waitedMs: 0, policy: POLICY, aborted: false }),
    { action: 'forward' },
  )
})

test('failedTurns 只收集以错误收尾的 turn，并带出错误码', () => {
  const events = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'HTTP_429', message: 'HTTP 429 配额' } } }),
    event(3, 'turn/start', { turn: 2 }),
    event(4, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  assert.deepEqual(failedTurns(events), [{ turn: 1, code: 'HTTP_429', message: 'HTTP 429 配额' }])
  assert.deepEqual(failedTurns([]), [])
})

/** 合成一次探测结果：只关心 status，其余字段给最小合法值。 */
function probe(status: number | null): GatewayProbe {
  return {
    ok: false,
    attempts: 3,
    waitedMs: 2_400,
    status,
    retryAfterRaw: null,
    retryAfterMs: null,
    rateLimitHeaders: [],
    detail: status === null ? '网络层失败：fetch failed' : `HTTP ${status}`,
  }
}

test('跳过只对 429 成立：传输失败 / 鉴权 / 5xx 都不许当成「网关挡住了」', () => {
  assert.equal(probeRateLimited(probe(429)), true)
  // 传输失败（连不上端点）：status 为 null，必须判死。
  assert.equal(probeRateLimited(probe(null)), false)
  assert.equal(probeRateLimited(probe(401)), false)
  assert.equal(probeRateLimited(probe(403)), false)
  assert.equal(probeRateLimited(probe(400)), false)
  assert.equal(probeRateLimited(probe(404)), false)
  assert.equal(probeRateLimited(probe(500)), false)
  assert.equal(probeRateLimited(probe(503)), false)
})
