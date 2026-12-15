/**
 * 场景 S8：`session-telemetry` 后端——跑一个 turn，收集并检查外发遥测。
 *
 * 后端是 `src/plugins/memory-telemetry.ts`（patch 清单里的一行），
 * 协调器在**装配期**就跟着它上线，所以本场景创建的会话从 `session/created` 起
 * 每一条权威事件都被捕获。
 *
 * 断言口径：
 *   - ledger 记录数 === 该会话的权威事件数（一条事件一条记录，顺序一致）；
 *   - 每条 ledger 记录字段齐全：channel/time/severity/attributes/body/sourceEvent；
 *   - `attributes` 带 `session.id`、`session.format_version`、`event.type`、`event.seq`，
 *     且与 `sourceEvent.sessionId`、`sourceEvent.envelope` 自洽；
 *   - 严重级别是捕获时预映射的：`tool/result` 非错误 → `info`；
 *   - dispose 时补一条 `channel: 'ops'` 的 `shutdown` 标记（没有 sourceEvent，不会被误认成 ledger）；
 *   - `flush()` 至少被 `sessions.flush()` 触发一次。
 *
 * 出题意图：把「遥测外发」拆成可断言的三件事——一条权威事件对应一条 ledger 记录、
 *   严重级别在捕获时预映射、ops 生命周期标记不带 sourceEvent（不会被误认成 ledger 行）。
 * 知识点锚点：[K12] ledger 一条权威事件一条记录，severity 预映射，ops 记录不带 sourceEvent
 *
 * @module dsh-session-demo/scenarios/telemetry
 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { SessionTelemetryRecord } from '@deepseek-ai/dsh-session-telemetry'
import { assert, userMessage, type ScenarioOptions } from '../harness.ts'
import type { MemorySessionTelemetryBackend } from '../plugins/memory-telemetry.ts'

/** 本场景至少应看到的 ledger 记录数（一次工具 turn 的实测下限）。 */
export const MIN_LEDGER_RECORDS = 12

/** 场景观察结果，供测试直接断言。 */
export interface TelemetryReport {
  readonly sessionId: string
  /** 该会话的权威事件数（`sessionQuery.readSession`）。 */
  readonly sessionEventCount: number
  /** 该会话的 ledger 记录数。 */
  readonly ledgerCount: number
  /** 该会话的 ops 记录（dispose 后的 shutdown 标记）。 */
  readonly opsCount: number
  /** 事件类型直方图（来自记录自身，不从权威日志推）。 */
  readonly types: readonly string[]
  /** 严重级别直方图。 */
  readonly severities: readonly string[]
  /** 每条 ledger 记录是否都通过了字段完整性检查。 */
  readonly fieldsComplete: boolean
  /** `tool/result` 记录的严重级别。 */
  readonly toolResultSeverity: string | undefined
  /** `flush()` 被触发的次数（本场景前后差值）。 */
  readonly flushHints: number
  /** 后端本体：整树 dispose 后它的 `shutdowns` 会 +1。 */
  readonly backend: MemorySessionTelemetryBackend
}

/** 字段完整性检查：一条 ledger 记录该有的东西。 */
function ledgerFieldsOk(record: SessionTelemetryRecord): boolean {
  const envelope = record.sourceEvent?.envelope
  const attributes = record.attributes
  return record.channel === 'ledger'
    && typeof record.time === 'number' && record.time > 0
    && (record.severity === 'info' || record.severity === 'warn' || record.severity === 'error')
    && record.sourceEvent !== undefined
    && typeof record.sourceEvent.sessionId === 'string'
    && envelope !== undefined
    && typeof envelope.type === 'string'
    && typeof envelope.seq === 'number'
    && !('data' in (envelope as unknown as Record<string, unknown>))
    && typeof attributes['session.id'] === 'string'
    && attributes['session.id'] === record.sourceEvent.sessionId
    && attributes['session.format_version'] === 4
    && attributes['event.type'] === envelope.type
    && attributes['event.seq'] === envelope.seq
    && record.body !== undefined
}

/** 按 key 计数的直方图。 */
function histogram(values: readonly string[]): string[] {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts].map(([value, count]) => `${value}×${count}`)
}

/**
 * 打印用的可移植投影：把每次运行都会变的字段（epoch 毫秒、会话 id、cwd）换成占位符，
 * 这样 Node 与 Bun 两次运行、以及不同机器上的输出能逐行对比；字段名与形态保持原样。
 */
function portable(record: SessionTelemetryRecord): unknown {
  const attributes = Object.fromEntries(Object.entries(record.attributes).map(([key, value]) => [
    key,
    key === 'session.id' ? '<session-id>' : key === 'session.cwd' ? '<cwd>' : value,
  ]))
  return {
    ...record.sourceEvent === undefined
      ? {}
      : { sourceEvent: { sessionId: '<session-id>', envelope: { ...record.sourceEvent.envelope, time: '<epoch-ms>' } } },
    channel: record.channel,
    time: '<epoch-ms>',
    severity: record.severity,
    attributes,
    body: record.body,
  }
}

/** 打印一条记录（一行，可移植投影）。 */
function showRecord(record: SessionTelemetryRecord): string {
  const json = JSON.stringify(portable(record))
  return json.length <= 400 ? json : `${json.slice(0, 400)}…`
}

/**
 * 跑一个真实 turn 并检查外发遥测。
 * @param ctx - 已装配的 context（patch 里挂了 memory-telemetry）。
 * @param options - `print: false` 时只跑不打印（测试里用）。
 * @returns 观察结果。
 */
export async function runTelemetryScenario(
  ctx: Context,
  options: ScenarioOptions = {},
): Promise<TelemetryReport> {
  const say = options.print === false ? (): void => {} : console.log
  say('\n=== S8 session-telemetry 后端 ===')
  const backend = ctx.sessionTelemetry as MemorySessionTelemetryBackend
  say(`后端：${backend.constructor.name}（sharing=${backend.sharing}，capture=live，服务键 sessionTelemetry）`)
  assert(backend.sharing === 'full', '内存后端声明的共享模式应当是 full')

  const flushesBefore = backend.flushHints
  const sessionId = SessionId(`session-telemetry-${Date.now().toString(36)}`)
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: process.cwd() },
    agentOptions: { provider: 'lab-scripted', model: 'telemetry' },
  })
  try {
    // 脚本第 1 步调 word_count，第 2 步给最终回答（model=telemetry 独立计步）。
    handle.agent.followup(userMessage('用 word_count 统计 deepseek harness'))
    await handle.agent.whenIdle()
    await ctx.sessions.flush(handle.agent.session)
  } finally {
    // dispose 在会话终止边上补一条 ops `shutdown`，再等后端 shutdown()。
    await handle.dispose()
  }

  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  // [K12] ledger 一条权威事件一条记录：条数与顺序都必须与权威日志一致。
  // severity 在捕获时就预映射好（tool/result 非错误 ⇒ info）；ops 记录不带 sourceEvent，
  // 所以永远不会被误认成 ledger 行。
  const mine = backend.records.filter(record => record.attributes['session.id'] === String(sessionId))
  const ledger = mine.filter(record => record.channel === 'ledger')
  const ops = mine.filter(record => record.channel === 'ops')
  const types = ledger.map(record => String(record.attributes['event.type']))
  const severities = ledger.map(record => record.severity)

  say(`turn 完成：权威事件 ${snapshot.events.length} 条；遥测 ledger ${ledger.length} 条 + ops ${ops.length} 条`)
  say(`事件类型分布：${histogram(types).join(', ')}`)
  say(`severity 分布：${histogram(severities).join(', ')}`)

  assert(ledger.length >= MIN_LEDGER_RECORDS, `遥测记录至少 ${MIN_LEDGER_RECORDS} 条（实际 ${ledger.length}）`)
  assert(ledger.length === snapshot.events.length, '一条权威事件应当对应一条 ledger 记录')
  assert(
    JSON.stringify(types) === JSON.stringify(snapshot.events.map(event => event.type)),
    'ledger 记录顺序必须与权威会话日志一致',
  )

  const fieldsComplete = ledger.every(ledgerFieldsOk)
  say(`字段完整性（每条 ledger 的 channel/time/severity/attributes/sourceEvent/body）：${fieldsComplete}`)
  assert(fieldsComplete, '每条 ledger 记录都必须字段齐全且自洽')

  const toolResult = ledger.find(record => record.attributes['event.type'] === 'tool/result')
  if (toolResult === undefined) throw new Error('断言失败：工具 turn 应当产生 tool/result 记录')
  const toolResultSeverity = toolResult.severity
  const bodyBytes = JSON.stringify(toolResult.body).length
  say(`tool/result 记录：severity=${toolResultSeverity}，body 是 data 的深拷贝（${bodyBytes} 字节）`)
  assert(toolResultSeverity === 'info', '非错误 tool/result 的严重级别应当是 info')

  const shutdown = ops.find(record => record.attributes['telemetry.op'] === 'shutdown')
  if (shutdown === undefined) throw new Error('断言失败：dispose 后应当有一条 ops shutdown 标记')
  assert(shutdown.sourceEvent === undefined, 'ops 记录不带 sourceEvent（不会被误认成 ledger 行）')
  say(`ops shutdown 标记：${showRecord(shutdown)}`)

  const flushHints = backend.flushHints - flushesBefore
  say(`flush() 提示：${flushHints} 次（sessions.flush 触发）；shutdown() 由协调器在整树 dispose 时 await`)
  assert(flushHints >= 1, 'sessions.flush 应当触发后端 flush() 提示')

  const sample = ledger.find(record => record.attributes['event.type'] === 'turn/start') ?? (ledger[0] as SessionTelemetryRecord)
  say(`样例 ledger 记录：${showRecord(sample)}`)
  say(`样例 tool/result 记录：${showRecord(toolResult)}`)

  return {
    sessionId: String(sessionId),
    sessionEventCount: snapshot.events.length,
    ledgerCount: ledger.length,
    opsCount: ops.length,
    types,
    severities,
    fieldsComplete,
    toolResultSeverity,
    flushHints,
    backend,
  }
}
