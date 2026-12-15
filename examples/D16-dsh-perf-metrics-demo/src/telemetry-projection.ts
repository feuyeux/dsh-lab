/**
 * telemetry-projection.ts —— 把"导出的那份事件"折成 span 树与指标（纯函数）。
 *
 * 为什么需要这一层：dsh-otel 通道只发 OTLP **log** 记录（一条会话事件一条记录，
 * `eventName: "session-log"`），DSH 自身没有任何 span/metric 生产者。所以遥测侧
 * 的 span / metric 不是"上游本来就有"，而是**消费方**（本示例）在 collector 侧
 * 按 OTel GenAI 语义把记录折出来的投影：
 *   - span：`dsh.session` ⊃ `dsh.turn` ⊃ `dsh.step` 三层，时间取事件自身的
 *     时间戳（turn/start → turn/end、step/start → step/end），不自己计时；
 *   - metric：turn / step / tool-call 计数与 gen_ai.usage.* token 累计，
 *     全部来自记录里的 `usage` 字段。
 *
 * 口径的要点：这里折的是**记录**，不是本地日志。记录有多少条、截断在哪一条，
 * 投影出来的数字就跟着变——这正是下面与 session-stats 对账时要解释的差。
 *
 * 纯函数 + 可单独断言：`src/telemetry.test.ts` 用合成事件钉住边界。
 *
 * 出题意图：让学习者看清「span / metric 不是上游本来就有的」——dsh-otel 只发 OTLP log
 *   记录，三层 span 与 7 个 Counter 是消费方按 OTel GenAI 约定折出来的投影。
 * 知识点锚点：[K12]（编号见 README「0 知识点清单」）
 */
import { assistantStreamFirstTokenTime } from '@deepseek-ai/dsh-llm'
import type { AssistantStreamRecord } from '@deepseek-ai/dsh-llm'

/** 远程记录里的一条会话事件：seq/time/type 三件必须齐全，data 可以不认识。 */
export interface ProjectedEvent {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly data: Record<string, unknown>
}

/** 一次折叠得到的整体事实（数出来的，不是猜的）。 */
export interface TelemetryFacts {
  /** 记录条数（= 导出的事件条数）。 */
  readonly events: number
  /** 闭合的 turn 数（turn/start 与 turn/end 配对成功）。 */
  readonly turns: number
  /** 闭合的 step 数（step/end 的条数，与 sessionStats.steps 同一权威事件）。 */
  readonly steps: number
  /** tool/call 的条数。 */
  readonly toolCalls: number
  /** 已提交 assistant/message 上报的输入 token 累计。 */
  readonly inputTokens: number
  /** 已提交 assistant/message 上报的输出 token 累计。 */
  readonly outputTokens: number
  /** 已提交 assistant/message 上报的 cache 读 token 累计。 */
  readonly cacheReadTokens: number
}

/** 一个待导出的 span（还没进 SDK；导出层就是用这些字段调 startSpan / end）。 */
export interface SpanSpec {
  readonly name: string
  /** 父 span 在数组里的下标；根为 null。 */
  readonly parent: number | null
  /** 打开该 span 的事件序号，用来稳定排序（同样时刻的父子不靠时间戳抢顺序）。 */
  readonly orderSeq: number
  readonly startMs: number
  readonly endMs: number
  readonly attributes: Record<string, string | number | boolean>
}

/** 一个待导出的指标（计数器口径，值是确定性的整数）。 */
export interface MetricSpec {
  readonly name: string
  readonly description: string
  readonly unit: string
  readonly value: number
}

/** 投影结果：span 树 + 指标 + 事实，一次折叠全给。 */
export interface TelemetryView {
  readonly facts: TelemetryFacts
  readonly spans: readonly SpanSpec[]
  readonly metrics: readonly MetricSpec[]
}

/** 读一个对象字段；类型不对就当作缺席。 */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 把一条 OTLP 记录的 `content` 属性还原成事件。
 * 记录里的 content 是完整事件信封的 JSON 字符串（本示例的采集策略原样写入），
 * 所以 seq / time / type 必须能读出来，读不出就是记录格式坏了 —— 直接抛。
 * @param content - 记录 attributes.content 的字符串值。
 * @returns 还原后的事件。
 */
export function eventFromContent(content: string): ProjectedEvent {
  const parsed = record(JSON.parse(content))
  if (parsed === undefined) throw new Error('遥测记录 content 不是对象')
  const seq = finiteNumber(parsed.seq)
  const time = finiteNumber(parsed.time)
  const type = parsed.type
  if (seq === undefined || time === undefined || typeof type !== 'string') {
    throw new Error(`遥测记录 content 缺 seq/time/type：${content.slice(0, 80)}`)
  }
  return { seq, time, type, data: record(parsed.data) ?? {} }
}

/** usage 的三个桶；缺席按 0 计（夹具两条流都上报，这里只是防御）。 */
function usageBuckets(value: unknown): { input: number; output: number; cacheRead: number } {
  const usage = record(value) ?? {}
  return {
    input: Math.max(0, finiteNumber(usage.inputTokens) ?? 0),
    output: Math.max(0, finiteNumber(usage.outputTokens) ?? 0),
    cacheRead: Math.max(0, finiteNumber(usage.cacheReadTokens) ?? 0),
  }
}

interface TurnAccumulator {
  startMs: number
  endMs: number | null
  steps: number
  reason: string | null
  openSeq: number
}

interface StepAccumulator {
  turn: number
  step: number
  startMs: number
  /** 收尾时刻：`assistant/message` 或 `step/end` 先到先记；未收尾保持 null。 */
  endMs: number | null
  openSeq: number
  usage: { input: number; output: number; cacheRead: number } | null
  firstToken: boolean
  toolCalls: number
}

/**
 * 把一串导出的会话事件折成 span 树 + 指标 + 事实。
 *
 * 折叠口径与 session-stats 对齐的地方和不对齐的地方都写在注释里：
 * - `steps` 数 `step/end`（与 sessionStats 的权威事件相同）；
 * - `turns` 数**闭合**的 turn，而 sessionStats 数"至少有一个闭合 step 的 turn"——
 *   没有 step 的 turn（输入被拒 / 空输入）会在这里多算一次，这是口径差之一；
 * - `outputTokens` 只取已提交 `assistant/message` 的 usage，`assistant/attempt`
 *   （重试前的失败流）不贡献 token，但会贡献记录条数。
 * @param events - 导出侧收到的事件（顺序不限，内部按 seq 排序）。
 * @param provider - 记录在根 span 上的 provider 名（`gen_ai.provider.name`）。
 * @returns 投影结果。
 */
export function foldTelemetry(events: readonly ProjectedEvent[], provider: string): TelemetryView {
  // [K12] 这里折的是**记录**，不是本地日志：记录有多少条、截断在哪一条，
  // 投影出来的数字就跟着变——这正是与 session-stats 对账时要解释的差。
  const ordered = [...events].sort((a, b) => a.seq - b.seq)
  const turns = new Map<number, TurnAccumulator>()
  const steps = new Map<string, StepAccumulator>()
  let toolCalls = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0

  const stepKey = (turn: number, step: number): string => `${turn}:${step}`

  for (const event of ordered) {
    const turn = finiteNumber(event.data.turn)
    const step = finiteNumber(event.data.step)
    switch (event.type) {
      case 'turn/start': {
        if (turn === undefined) break
        turns.set(turn, { startMs: event.time, endMs: null, steps: 0, reason: null, openSeq: event.seq })
        break
      }
      case 'turn/end': {
        if (turn === undefined) break
        const current = turns.get(turn)
        if (current === undefined) break
        const reason = record(event.data.reason)
        current.endMs = event.time
        current.reason = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
        break
      }
      case 'step/start': {
        if (turn === undefined || step === undefined) break
        steps.set(stepKey(turn, step), {
          turn, step, startMs: event.time, endMs: null, openSeq: event.seq,
          usage: null, firstToken: false, toolCalls: 0,
        })
        break
      }
      case 'assistant/attempt': {
        if (turn === undefined || step === undefined) break
        const current = steps.get(stepKey(turn, step))
        if (current === undefined) break
        const stream = Array.isArray(event.data.stream) ? event.data.stream : undefined
        if (stream !== undefined && assistantStreamFirstTokenTime(stream as readonly AssistantStreamRecord[]) !== undefined) {
          current.firstToken = true
        }
        break
      }
      case 'assistant/message': {
        if (turn === undefined || step === undefined) break
        const current = steps.get(stepKey(turn, step))
        if (current === undefined) break
        current.endMs = Math.max(current.endMs ?? current.startMs, event.time)
        const stream = Array.isArray(event.data.stream) ? event.data.stream : undefined
        if (current.firstToken || (stream !== undefined && assistantStreamFirstTokenTime(stream as readonly AssistantStreamRecord[]) !== undefined)) {
          current.firstToken = true
        }
        const buckets = usageBuckets(event.data.usage)
        current.usage = buckets
        inputTokens += buckets.input
        outputTokens += buckets.output
        cacheReadTokens += buckets.cacheRead
        break
      }
      case 'tool/call': {
        toolCalls += 1
        if (turn === undefined || step === undefined) break
        const current = steps.get(stepKey(turn, step))
        if (current !== undefined) current.toolCalls += 1
        break
      }
      case 'step/end': {
        if (turn === undefined || step === undefined) break
        const current = steps.get(stepKey(turn, step))
        if (current === undefined) break
        current.endMs = Math.max(current.endMs ?? current.startMs, event.time)
        const currentTurn = turns.get(turn)
        if (currentTurn !== undefined) currentTurn.steps += 1
        break
      }
      default:
        break
    }
  }

  const firstTime = ordered[0]?.time ?? 0
  const lastTime = ordered[ordered.length - 1]?.time ?? firstTime
  const closedTurns = [...turns.values()].filter(entry => entry.endMs !== null)
  const closedSteps = [...steps.values()].filter(entry => entry.endMs !== null)

  const facts: TelemetryFacts = {
    events: ordered.length,
    turns: closedTurns.length,
    steps: ordered.filter(event => event.type === 'step/end').length,
    toolCalls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
  }

  // ── span 树：根 → turn → step，三者都按"打开它的事件序号"排 ──────────────
  const spans: SpanSpec[] = [{
    name: 'dsh.session',
    parent: null,
    orderSeq: -1,
    startMs: firstTime,
    endMs: lastTime,
    attributes: {
      'dsh.session.events': facts.events,
      'dsh.session.turns': facts.turns,
      'dsh.session.steps': facts.steps,
      'gen_ai.provider.name': provider,
    },
  }]

  const turnIndex = new Map<number, number>()
  for (const [index, entry] of [...turns.entries()].sort((a, b) => a[1].openSeq - b[1].openSeq)) {
    turnIndex.set(index, spans.length)
    spans.push({
      name: 'dsh.turn',
      parent: 0,
      orderSeq: entry.openSeq,
      startMs: entry.startMs,
      endMs: entry.endMs ?? lastTime,
      attributes: {
        'dsh.turn.index': index,
        'dsh.turn.steps': entry.steps,
        'dsh.turn.reason': entry.reason ?? 'unclosed',
        'dsh.turn.closed': entry.endMs !== null,
      },
    })
  }

  for (const entry of closedSteps.sort((a, b) => a.openSeq - b.openSeq)) {
    const attributes: Record<string, string | number | boolean> = {
      'dsh.step.turn': entry.turn,
      'dsh.step.index': entry.step,
      'dsh.step.first_token': entry.firstToken,
      'dsh.step.tool_calls': entry.toolCalls,
    }
    if (entry.usage !== null) {
      attributes['gen_ai.usage.input_tokens'] = entry.usage.input
      attributes['gen_ai.usage.output_tokens'] = entry.usage.output
    }
    spans.push({
      name: 'dsh.step',
      parent: turnIndex.get(entry.turn) ?? 0,
      orderSeq: entry.openSeq,
      startMs: entry.startMs,
      endMs: entry.endMs ?? entry.startMs,
      attributes,
    })
  }

  const metrics: MetricSpec[] = [
    { name: 'dsh.session.events', description: '导出的会话事件条数', unit: '1', value: facts.events },
    { name: 'dsh.session.turns', description: '闭合的 turn 数', unit: '1', value: facts.turns },
    { name: 'dsh.session.steps', description: '闭合的 step 数', unit: '1', value: facts.steps },
    { name: 'dsh.session.tool_calls', description: '模型发起的工具调用数', unit: '1', value: facts.toolCalls },
    { name: 'gen_ai.usage.input_tokens', description: '已提交请求的输入 token 累计', unit: 'token', value: facts.inputTokens },
    { name: 'gen_ai.usage.output_tokens', description: '已提交请求的输出 token 累计', unit: 'token', value: facts.outputTokens },
    { name: 'gen_ai.usage.cache_read_tokens', description: 'cache 命中读取的 token 累计', unit: 'token', value: facts.cacheReadTokens },
  ]

  return { facts, spans, metrics }
}
