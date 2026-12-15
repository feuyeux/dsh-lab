/**
 * gateway.ts —— 真实网关的「网关侧」两件事：有界限流重试，与限流时的明确跳过。
 *
 * 为什么单独成文件：本示例的指标全部来自真实流，而真实网关会限流（HTTP 429）。
 * 限流既不是被测系统的性能缺陷，也不能靠改阈值抹平——所以它必须有自己的一条路径：
 *
 *   1. **重试**发生在 `llm/stream` 瀑布上，且只在「首块就是错误 finish」时重试。
 *      这条判据等价于「一个 token 都还没发出去」：TTFT 的口径是 step/start → 首个
 *      非空 delta，一旦有 delta 出了适配器就不能重来（重来会造出第二段首字延迟）。
 *      重试本身仍会留在 TTFT 里（退避等待发生在首个 delta 之前），所以调用方要在
 *      输出里标明本轮重试过几次，不许把重试后的数字当成第一轮的成绩。
 *   2. **跳过**是重试耗尽后的结论：把「网关限流」与「性能不达标」分开——前者不是
 *      被测系统的缺陷。跳过要打印状态码与 retry-after、点名被跳过的断言、列出仍
 *      有效的结论，并且绝不记成「通过」（本仓纪律：量不到不算达标）。
 *
 * 为什么不改适配器里的 fetch：`anthropic-compat` 是三份同源副本（D04 / D15 / D16），
 * 由根层 `check:copies` 逐字节守卫；把重试塞进副本会让四份代码开始漂移。`llm/stream`
 * 是上游给的官方缝（「Waterfall around every streaming model call (retry, replay,
 * routing)」），dsh-llm-retry 走的也是这条路，本示例沿用同一条缝。
 *
 * 出题意图：限流不是「测不出就跳过」的借口，而是一个必须被区分开的第三方事实——
 *   重试有界、跳过有据、结论降级但不失真。
 * 知识点锚点：[K16]（编号见 README「0 知识点清单」）
 */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** 一个有界重试策略：总尝试次数（含首次）、退避基数、单次封顶、等待合计上限。 */
export interface RetryPolicy {
  /** 总尝试次数（含首次）。3 = 首次 + 2 次重试。 */
  readonly attempts: number
  /** 退避等待合计上限（毫秒）：到顶就放弃重试，把失败交回去走跳过路径。 */
  readonly budgetMs: number
  /** 第一次退避的等待（毫秒），之后按 ×2 递增。 */
  readonly baseDelayMs: number
  /** 单次退避的封顶（毫秒）。 */
  readonly maxDelayMs: number
}

/** 一次真实发生的重试（只记成功进入重试的那些，被预算拦下的不记）。 */
export interface RetryEvent {
  /** 第几次尝试之后等这一次（1 表示首次失败后的第一次重试）。 */
  readonly attempt: number
  /** 触发重试的失败码（如 `HTTP_429`）。 */
  readonly code: string
  /** 实际等待的毫秒数。 */
  readonly waitMs: number
  /** 端点给的 retry-after（毫秒）；没给就是 null。 */
  readonly retryAfterMs: number | null
}

/** 重试台账：调用方按轮次读取，用来在输出里标明「本轮重试过 N 次」。 */
export interface RetryLedger {
  readonly events: RetryEvent[]
  /** 已发生的重试次数。 */
  total(): number
  /** 指定下标之后新增的重试事件（按轮切分用）。 */
  since(mark: number): readonly RetryEvent[]
}

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} 应当是 ≥1 的整数，收到：${raw}`)
  return value
}

/**
 * 默认策略，两个数各有理由（都能用环境变量覆盖）：
 *
 * - `attempts = 3`（首次 + 2 次重试）：网关 429 有两种成因——本窗口配额用尽，或瞬时
 *   并发上限。前者重试无用，后者常在数秒内释放；两次退避足以把两者分开。再多只会把
 *   一个「要人去处理配额」的事实拖成长时间挂起。
 * - `budgetMs = 20000`：退避等待合计上限。本示例要在「网关当时状态的一次快照」这个
 *   可比的窗口里跑完；等待超过 20s 说明不是抖动而是配额/规格问题，应尽快把结论降级
 *   为「跳过」，而不是让读者对着一个挂住的进程猜。
 * - 800ms 起、单次封顶 8s：两次退避分别是 0.8s 与 1.6s，总量仍在上面 20s 的预算内，
 *   不会出现「一次退避就吃光预算」的退化。
 *
 * 为什么是函数而不是常量：`.env` 在 `loadDotEnv()` 之后才进进程环境，而模块顶层的
 * 常量会在 import 时就算完——写成函数由调用方在 `.env` 加载后取值。
 */
export function resolveRetryPolicy(): RetryPolicy {
  return {
    attempts: positiveInt('PERF_RETRY_ATTEMPTS', 3),
    budgetMs: positiveInt('PERF_RETRY_BUDGET_MS', 20_000),
    baseDelayMs: 800,
    maxDelayMs: 8_000,
  }
}

/** 值得重试的失败码：限流、服务端 5xx、超时与传输层错误；鉴权/参数错误不在其列。 */
const RETRYABLE_CODE = /^(?:RATE_LIMIT|SERVER|TIMEOUT|TRANSPORT|HTTP_(?:429|500|502|503|504|529))$/

/** 这个失败码是否值得重试。 */
export function retryableCode(code: string): boolean {
  return RETRYABLE_CODE.test(code)
}

/** 这个失败码是否属于「网关侧限流」（跳过路径的判据）。 */
export function isRateLimitCode(code: string): boolean {
  return code === 'RATE_LIMIT' || code === 'HTTP_429'
}

/** `HTTP_429` → 429；`RATE_LIMIT` 这类没有状态码的码返回 null。 */
export function statusOfCode(code: string): number | null {
  const match = /^HTTP_(\d{3})$/.exec(code)
  return match === null ? null : Number(match[1])
}

/**
 * 解析 `retry-after` 响应头：秒数或 HTTP 日期，两种都接受。
 * 解析不了（空串、垃圾值）返回 null——宁可退回指数退避，也不猜一个假等待。
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const at = Date.parse(trimmed)
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null
}

/**
 * 下一次退避等多久：端点给了 retry-after 就用它（这是它的语义），否则指数退避。
 * 两者都受 `maxDelayMs` 封顶——「尊重 retry-after」与「有界」在这里折中：端点要求
 * 等待超过封顶值时，等待本身已说明这不是抖动，预算检查会把这次重试降级为跳过。
 */
export function nextDelayMs(policy: RetryPolicy, attempt: number, retryAfterMs: number | null = null): number {
  const requested = retryAfterMs ?? policy.baseDelayMs * 2 ** Math.max(0, attempt - 1)
  return Math.min(requested, policy.maxDelayMs)
}

/** 一次流式调用的重试判决。 */
export type RetryDecision =
  | { readonly action: 'forward' }
  | { readonly action: 'retry'; readonly waitMs: number; readonly code: string; readonly retryAfterMs: number | null }

/**
 * 判决这次调用要不要重试。全部条件缺一不可：
 *
 * - **首块就是错误 finish**（`stream` 一开始就结束、或有内容但第一块是失败）：
 *   有 delta 出过适配器就说明首 token 已经发出，重来等于伪造一段新的首字延迟；
 * - 失败码值得重试（限流 / 5xx / 超时 / 传输）；
 * - 还没用完尝试次数，且这次退避不会冲破等待上限；
 * - 调用方没有取消。
 */
export function retryDecision(input: {
  readonly firstChunk: StreamChunk | undefined
  readonly attempt: number
  readonly waitedMs: number
  readonly policy: RetryPolicy
  readonly aborted: boolean
}): RetryDecision {
  const { firstChunk, attempt, waitedMs, policy, aborted } = input
  if (aborted || firstChunk === undefined) return { action: 'forward' }
  if (firstChunk.type !== 'finish' || firstChunk.reason.kind !== 'error') return { action: 'forward' }
  const failure = firstChunk.reason.failure
  if (!retryableCode(failure.code)) return { action: 'forward' }
  if (attempt >= policy.attempts) return { action: 'forward' }
  const retryAfterMs = failure.providerRetryAfterMs ?? null
  const waitMs = nextDelayMs(policy, attempt, retryAfterMs)
  if (waitedMs + waitMs > policy.budgetMs) return { action: 'forward' }
  return { action: 'retry', waitMs, code: failure.code, retryAfterMs }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/** 把内层迭代器剩下的块原样转发（重试判决之后不再干预）。 */
async function* forwardRest(iterator: AsyncIterator<StreamChunk>): AsyncGenerator<StreamChunk> {
  for (;;) {
    const item = await iterator.next()
    if (item.done === true) return
    yield item.value
  }
}

/**
 * 在 `llm/stream` 瀑布上装上「首块失败才重试」的包装，返回重试台账。
 *
 * 为什么用瀑布而不是包住适配器：瀑布是唯一同时覆盖 `llm.stream()` 与
 * `prepareCall().stream()` 两条派发路径的缝，而 `next()` 只允许调用一次——所以重试
 * 重新走一次 `ctx.llm.stream(options)`，并用 `depth` 标记挡住套娃（内层直接透传）。
 */
export function installGatewayRetry(ctx: Context, policy: RetryPolicy = resolveRetryPolicy()): RetryLedger {
  const events: RetryEvent[] = []
  let depth = 0

  ctx.on('llm/stream', (options, next) => {
    if (depth > 0) return next()
    return retryingStream(options)
  })

  async function* retryingStream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    let waitedMs = 0
    for (let attempt = 1; ; attempt += 1) {
      depth += 1
      let inner: AsyncIterable<StreamChunk>
      try {
        inner = ctx.llm.stream(options)
      } finally {
        depth -= 1
      }
      const iterator = inner[Symbol.asyncIterator]()
      const first = await iterator.next()
      const decision = retryDecision({
        firstChunk: first.done === true ? undefined : first.value,
        attempt,
        waitedMs,
        policy,
        aborted: options.signal?.aborted ?? false,
      })
      if (decision.action === 'forward' || first.done === true) {
        if (first.done !== true) yield first.value
        yield* forwardRest(iterator)
        return
      }
      // 这次尝试一个 token 都没发出去（首块是失败 finish），丢弃它再等一会儿重来。
      await iterator.return?.()
      await sleep(decision.waitMs)
      waitedMs += decision.waitMs
      events.push({ attempt, code: decision.code, waitMs: decision.waitMs, retryAfterMs: decision.retryAfterMs })
    }
  }

  return {
    events,
    total: () => events.length,
    since: (mark: number) => events.slice(mark),
  }
}

/** 探测结果：能不能测，以及（被限流时）网关给了什么证据。 */
export interface GatewayProbe {
  readonly ok: boolean
  /** 一共发了多少次请求（含首次）。 */
  readonly attempts: number
  /** 探测阶段的退避等待合计。 */
  readonly waitedMs: number
  /** 最后一次响应的状态码；网络层失败时为 null。 */
  readonly status: number | null
  /** `retry-after` 头原文；没给就是 null。 */
  readonly retryAfterRaw: string | null
  /** 解析后的 retry-after（毫秒）。 */
  readonly retryAfterMs: number | null
  /** 实测到的限流相关响应头，形如 `x-ratelimit-limit-requests=30`。 */
  readonly rateLimitHeaders: readonly string[]
  /** 响应体摘要（端点自己写的原因，不含凭据）。 */
  readonly detail: string
}

/** 探测请求要的参数。 */
export interface ProbeOptions {
  readonly baseURL: string
  readonly apiKey: string
  readonly model: string
  readonly anthropicVersion?: string
  readonly policy?: RetryPolicy
}

/** 限流相关响应头：retry-after 与各家的 x-ratelimit-* / anthropic-ratelimit-*。 */
const RATE_LIMIT_HEADER = /^(?:retry-after|retry-after-ms|x-ratelimit-.*|ratelimit-.*|anthropic-ratelimit-.*)$/i

/**
 * 探测失败是否属于**限流**——这是「跳过」的唯一理由。
 *
 * 只有 429 算：传输失败（连不上 / DNS / TLS）、鉴权失败（401/403）、路由错误
 * （404/400）、5xx 都必须照常判死。否则「真实回归」会被当成「网关挡了」静默放行，
 * 那比断言失败危险得多——本示例的跳过路径就是为了不把两类事实混在一起才存在的。
 */
export function probeRateLimited(probe: GatewayProbe): boolean {
  return probe.status !== null && isRateLimitCode(`HTTP_${probe.status}`)
}

/**
 * 开跑前探一次网关：拿状态码与限流响应头，决定「现在能不能测」。
 *
 * 为什么要自己发这一次请求：会话日志只留错误码与响应体，**不转发响应头**（三份
 * 同源适配器由 check:copies 守卫，本示例不改它），而跳过结论要写清状态码与
 * retry-after——只有自己发一次才看得到。代价是一条几个 token 的最小请求。
 *
 * 探测本身也用同一套有界重试：它遇到的 429 与真正的测量调用没有区别。
 */
export async function probeGateway(options: ProbeOptions): Promise<GatewayProbe> {
  const policy = options.policy ?? resolveRetryPolicy()
  const endpoint = `${options.baseURL.replace(/\/$/, '')}/v1/messages`
  const body = JSON.stringify({
    model: options.model,
    max_tokens: 8,
    stream: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: '回一个字：好' }] }],
  })

  let waitedMs = 0
  let last: { status: number | null; retryAfterRaw: string | null; retryAfterMs: number | null; headers: string[]; detail: string } = {
    status: null, retryAfterRaw: null, retryAfterMs: null, headers: [], detail: '',
  }

  for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {
    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': options.apiKey,
          'anthropic-version': options.anthropicVersion ?? '2023-06-01',
        },
        body,
      })
    } catch (error) {
      last = {
        status: null, retryAfterRaw: null, retryAfterMs: null, headers: [],
        detail: `网络层失败：${error instanceof Error ? error.message : String(error)}`,
      }
      const wait = nextDelayMs(policy, attempt)
      if (attempt === policy.attempts || waitedMs + wait > policy.budgetMs) break
      await sleep(wait)
      waitedMs += wait
      continue
    }

    if (response.ok) {
      // 探测只要状态码：正文不读，取消掉即可（不解析 SSE、不影响网关的计量口径）。
      await response.body?.cancel().catch(() => undefined)
      return { ok: true, attempts: attempt, waitedMs, status: response.status, retryAfterRaw: null, retryAfterMs: null, rateLimitHeaders: [], detail: '' }
    }

    const retryAfterRaw = response.headers.get('retry-after')
    const retryAfterMs = parseRetryAfter(retryAfterRaw)
    const headers: string[] = []
    for (const [key, value] of response.headers) {
      if (RATE_LIMIT_HEADER.test(key)) headers.push(`${key.toLowerCase()}=${value}`)
    }
    const text = await response.text().catch(() => '')
    last = { status: response.status, retryAfterRaw, retryAfterMs, headers, detail: text.slice(0, 240) }

    const status = response.status
    const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529
    const wait = nextDelayMs(policy, attempt, retryAfterMs)
    if (!retryable || attempt === policy.attempts || waitedMs + wait > policy.budgetMs) break
    await sleep(wait)
    waitedMs += wait
  }

  return { ok: false, attempts: policy.attempts, waitedMs, status: last.status, retryAfterRaw: last.retryAfterRaw, retryAfterMs: last.retryAfterMs, rateLimitHeaders: last.headers, detail: last.detail }
}

/** 一轮里失败的 turn（`turn/end` 的 reason 是 error）。 */
export interface TurnFailure {
  readonly turn: number
  readonly code: string
  readonly message: string
}

/**
 * 从事件流里取出所有以错误收尾的 turn。
 *
 * 这是「网关限流」的本地判据：429 时 agent-loop 会落一条 `step/end` 与一条
 * `turn/end(reason.kind='error', error.code='HTTP_429')`，没有 `assistant/message`——
 * 于是 sessionStats 的 `ttftSteps` 停在 0，「两条 turn 都记到首 token」之类断言必然失败。
 * 先分类再断言，才能把「网关挡住」与「指标不达标」分开。
 */
export function failedTurns(events: readonly SessionEvent[]): TurnFailure[] {
  const out: TurnFailure[] = []
  for (const event of events) {
    if (event.type !== 'turn/end') continue
    const data = (event as { data?: { turn?: unknown; reason?: { kind?: string; error?: { code?: string; message?: string } } } }).data
    const reason = data?.reason
    if (reason?.kind !== 'error') continue
    out.push({
      turn: Number(data?.turn),
      code: reason.error?.code ?? 'UNKNOWN',
      message: reason.error?.message ?? '',
    })
  }
  return out
}

/** 跳过证据：判定来源、状态码、retry-after、被拦下的 turn。 */
export interface GatewaySkip {
  /** `probe`：开跑前的探测就被挡；`round`：跑着跑着被挡。 */
  readonly source: 'probe' | 'round'
  readonly status: number | null
  /** 失败码（`HTTP_429` / `RATE_LIMIT`）。 */
  readonly code: string
  /** 判定依据的可读描述（探测 / 第几轮哪个 turn）。 */
  readonly where: string
  readonly retryAfterRaw: string | null
  readonly rateLimitHeaders: readonly string[]
  readonly detail: string
  /** 一共尝试了几次真实请求（含首次）。 */
  readonly attempts: number
  readonly waitedMs: number
  /** 补测过的探测结果（只在 `round` 来源、且事后补探成功读到头时有值）。 */
  readonly reprobe: GatewayProbe | null
}

/** 探测被挡 → 跳过证据。 */
export function skipFromProbe(probe: GatewayProbe, where = '开跑前的一次探测请求'): GatewaySkip {
  return {
    source: 'probe',
    status: probe.status,
    code: probe.status === null ? 'TRANSPORT' : `HTTP_${probe.status}`,
    where,
    retryAfterRaw: probe.retryAfterRaw,
    rateLimitHeaders: probe.rateLimitHeaders,
    detail: probe.detail,
    attempts: probe.attempts,
    waitedMs: probe.waitedMs,
    reprobe: null,
  }
}

/** 轮次被挡 → 跳过证据（日志里没有响应头，事后再探一次补上）。 */
export function skipFromRounds(
  where: string,
  failures: readonly TurnFailure[],
  attempts: number,
  waitedMs: number,
  reprobe: GatewayProbe | null,
): GatewaySkip {
  const first = failures[0]!
  return {
    source: 'round',
    status: statusOfCode(first.code),
    code: first.code,
    where,
    retryAfterRaw: reprobe?.retryAfterRaw ?? null,
    rateLimitHeaders: reprobe?.rateLimitHeaders ?? [],
    detail: first.message.slice(0, 240),
    attempts,
    waitedMs,
    reprobe,
  }
}
