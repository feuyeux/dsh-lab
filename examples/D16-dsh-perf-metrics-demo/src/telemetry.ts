/**
 * telemetry.ts —— 遥测场景的入口（**离线**，不需要 LLM_API_KEY）：
 *
 *   S6  dsh-otel 的真实会话日志通道：两个消费方自有的通道（全量 / 截断）
 *       把同一段脚本化会话导出到一个 127.0.0.1 上的临时 collector，
 *       校验记录条数、eventName、sessionId 与 content 里的事件信封；
 *   S7  把导出的记录折成 span 树 + 指标，用真 OTel SDK 走**内存 exporter**
 *       导出（InMemorySpanExporter / InMemoryMetricExporter），打印 span 名与
 *       关键属性、指标名与值，并断言数量与数值；
 *   S8  与 session-stats（外加 token-meter）逐个数字对账：turns / steps /
 *       输出 token / 输入 token 的口径差在哪，差多少，为什么。
 *
 * 与 `start` 的分工：`pnpm start` 走真实模型，指标来自真流；本脚本走
 * `cordis.telemetry.patch.yml`（脚本化夹具 + otel），全程不碰网络、不读 key。
 * Node 与 Bun 除首行 runtime 标识外逐行一致：所有会抖的时间戳只断言不打印。
 *
 * 出题意图：让学习者看到遥测侧的口径是**对账**出来的——同一段会话过四个视角
 *   （session-stats / token-meter / otel 全量 / otel 截断），逐项解释差在哪、差多少。
 * 知识点锚点：[K13]（编号见 README「0 知识点清单」）
 */
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-stats'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-otel'
import type { SessionLogReporter } from '@deepseek-ai/dsh-otel'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { MODEL, PROVIDER, TOOL_NAME } from './seam.ts'
import { LoopbackCollector } from './telemetry-collector.ts'
import type { CollectedRecord } from './telemetry-collector.ts'
import { exportTelemetry, SCOPE_NAME } from './telemetry-export.ts'
import { eventFromContent, foldTelemetry } from './telemetry-projection.ts'
import type { ProjectedEvent, TelemetryView } from './telemetry-projection.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.telemetry.patch.yml')

const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

console.log(`runtime = ${runtimeLabel()}`)

/** 双运行时输出的首行标识（与 start 同一口径）。 */
function runtimeLabel(): string {
  return process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
}

function assert(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(`断言失败：${message}`)
}

/** 通道 scope：两个通道同一个 instrumentation scope，靠 resource 上的 dsh.capture 区分。 */
const CHANNEL_SCOPE = `${SCOPE_NAME}.session-log`

/** 采集策略：把一段会话事件按批次交给通道（生产适配器在这里做授权与脱敏）。 */
function reportEvents(reporter: SessionLogReporter, sessionId: SessionId, events: readonly SessionEvent[]): void {
  if (events.length === 0) return
  const first = events[0]!
  const last = events.at(-1)!
  reporter.reportSessionLogBatch({
    sessionId,
    formatVersion: 4,
    afterSeq: Number(first.seq) - 1,
    throughSeq: Number(last.seq),
    batchId: randomUUID(),
    purpose: 'conversation',
    events: events.map(event => ({ ...event, data: event.data })),
  })
}

/** 一个通道的导出结果：记录数 + 折出来的视图。 */
interface ChannelResult {
  readonly capture: string
  readonly records: readonly CollectedRecord[]
  readonly view: TelemetryView
}

const ctx = await boot(
  'dsh-perf-metrics-telemetry', CONFIG,
  loadOverlayPatches('dsh-perf-metrics-telemetry', PATCH),
  undefined, BASE_URL,
)

const failures: string[] = []
const collector = await LoopbackCollector.start()
assert(collector.url.startsWith('http://127.0.0.1:'), 'collector 必须只监听回环地址')
console.log(`本地 collector = 127.0.0.1:<临时端口>/v1/logs（不打印端口：它会变）`)

/** 造一个通道：独立队列、resource、exporter；目的地是本机 collector。 */
function openChannel(capture: string): SessionLogReporter {
  return ctx.otel.createSessionLogReporter({
    exporter: { url: collector.url },
    processor: { scheduledDelayMillis: 10, maxExportBatchSize: 64, maxQueueSize: 256 },
    scope: { name: CHANNEL_SCOPE, version: '0.2.0' },
    resourceAttributes: {
      'service.name': 'dsh-perf-metrics-demo',
      'service.version': '0.2.0',
      'dsh.capture': capture,
    },
    onFailure: (message, error) => { failures.push(`${capture}: ${message}${error === undefined ? '' : ` (${error.message})`}`) },
  })
}

// ── 会话：3 个 turn，第 2 个 turn 有 2 个 step（先调工具再收尾）─────────────
const sessionId = SessionId(`telemetry-${Date.now().toString(36)}`)
const events: SessionEvent[] = []
const offEvents = ctx.on('session/event', (session, event) => {
  if (String(session.id) === String(sessionId)) events.push(event)
})

const handle = await ctx.agents.create({
  sessionId,
  meta: { cwd: process.cwd() },
  agentOptions: { provider: PROVIDER, model: MODEL },
})
const agent = handle.agent

for (const prompt of ['第一轮：直接回答。', '第二轮：先记一个标记，再回答。', '第三轮：直接回答。']) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

const snapshot = ctx.sessionProjections.getProjections(agent.session, ['sessionStats', 'tokenUsage'])
const stats = snapshot.values.sessionStats
const usage = snapshot.values.tokenUsage
assert(stats !== undefined && usage !== undefined, '装配了 session-stats / token-meter 就应当读到两个投影键')
assert(stats.turns === 3 && stats.steps === 4, `脚本应当产出 3 turn / 4 step，实际 ${stats.turns}/${stats.steps}`)
assert(events.some(event => event.type === 'tool/call'), `第 2 轮的 tool/call 应当落进事件流（${TOOL_NAME}）`)

console.log('\n=== S6 dsh-otel 会话日志通道（离线，本地 collector）===')
console.log(`会话：3 turn / 4 step（provider=${PROVIDER}，model=${MODEL}，脚本化夹具）`)
console.log(`采集策略：session/event 追加流按批 reportSessionLogBatch()（${events.length} 条事件）`)

// ── 全量通道：把整个会话的每条事件都报出去 ────────────────────────────────
const fullChannel = openChannel('full')
reportEvents(fullChannel, sessionId, events)
await fullChannel.shutdown()

// ── 截断通道：只报"授权前缀"（截到 turn 2 的 turn/end）────────────────────
// [K13] 截断通道就是 FEEDBACK_ONLY 的语义：新反馈之前的记录不离开进程，之后的等下一次反馈。
// 所以遥测侧永远允许比本地日志少——对账时先问「导出覆盖到哪条 seq」。
const cutSeq = events.find(event => event.type === 'turn/end' && event.data.turn === 2)?.seq ?? events.length
const cutEvents = events.filter(event => event.seq <= cutSeq)
const cutChannel = openChannel('cut')
reportEvents(cutChannel, sessionId, cutEvents)
await cutChannel.shutdown()
offEvents()

assert(failures.length === 0, `通道不应当报失败：${failures.join('；')}`)
assert(collector.requests.length >= 2, '两条通道各自至少应当发出一次 HTTP 请求（真传输，不是 mock）')
console.log(`导出完成：full 通道 ${collector.records.filter(record => record.capture === 'full').length} 条记录、` +
  `cut 通道 ${collector.records.filter(record => record.capture === 'cut').length} 条记录（两次 shutdown 均已 drain）`)

/** 按 dsh.capture 取一个通道的记录。 */
function recordsOf(capture: string): readonly CollectedRecord[] {
  return collector.records.filter(record => record.capture === capture)
}

/** 记录 → 事件（一条记录是一个批次，content 里是 events 数组），并校验固定键。 */
function eventsOf(records: readonly CollectedRecord[], expected: readonly SessionEvent[]): ProjectedEvent[] {
  const projected = records.flatMap((record) => {
    assert(record.eventName === 'session-log', `记录 eventName 应当是 session-log，实际 ${record.eventName}`)
    assert(record.scope === CHANNEL_SCOPE, `记录 scope 应当是 ${CHANNEL_SCOPE}，实际 ${record.scope}`)
    assert(record.sessionId === String(sessionId), '记录 sessionId 应当与会话 id 一致')
    const parsed = JSON.parse(record.content) as { events?: unknown[] }
    assert(Array.isArray(parsed.events) && parsed.events.length > 0, '批次 content 应当带非空 events 数组')
    return parsed.events.map(event => eventFromContent(JSON.stringify(event)))
  })
  assert(projected.length === expected.length,
    `批内事件总数应当等于事件条数：${projected.length} != ${expected.length}`)
  projected.forEach((event, index) => {
    const source = expected[index]!
    assert(event.seq === source.seq && event.type === source.type,
      `记录 content 应当与本地事件逐条对齐：${event.seq}/${event.type} != ${source.seq}/${source.type}`)
  })
  return projected
}

const fullEvents = eventsOf(recordsOf('full'), events)
const cutEventsProjected = eventsOf(recordsOf('cut'), cutEvents)

const full = foldTelemetry(fullEvents, PROVIDER)
const cut = foldTelemetry(cutEventsProjected, PROVIDER)

const channels: ChannelResult[] = [
  { capture: 'full', records: recordsOf('full'), view: full },
  { capture: 'cut', records: recordsOf('cut'), view: cut },
]
for (const channel of channels) {
  console.log(`  ${channel.capture.padEnd(4)} 通道：${channel.records.length} 条记录 → ` +
    `${channel.view.spans.length} 个 span / ${channel.view.metrics.length} 个指标`)
}

console.log('\n=== S7 遥测侧投影：OTel span / metric（内存 exporter 读回）===')
const exported = await exportTelemetry(full)
console.log(`span（${exported.spans.length} 个，instrumentation scope = ${SCOPE_NAME}）：`)
for (const span of exported.spans) {
  const parent = span.parent ?? '-'
  const attributes = Object.entries(span.attributes)
    .sort(([left], [right]) => left < right ? -1 : 1)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ')
  console.log(`  ${span.name.padEnd(11)} parent=${parent.padEnd(11)} ${attributes}`)
}
console.log(`指标（${exported.metrics.length} 个，Counter / 内存 exporter）：`)
for (const metric of [...exported.metrics].sort((left, right) => left.name < right.name ? -1 : 1)) {
  console.log(`  ${metric.name.padEnd(28)} ${String(metric.value).padStart(4)} ${metric.unit.padEnd(5)} ${metric.description}`)
}

// 断言读的是**导出物**：数量、层级、关键属性、指标值四类。
assert(exported.spans.length === 8, `全量会话应当折出 8 个 span（1 session + 3 turn + 4 step），实际 ${exported.spans.length}`)
assert(exported.spans.filter(span => span.name === 'dsh.turn').length === 3, 'turn span 应当有 3 个')
assert(exported.spans.filter(span => span.name === 'dsh.step').length === 4, 'step span 应当有 4 个')
assert(exported.spans.filter(span => span.parent === null).length === 1, '根 span 只能有一个')
assert(exported.spans.every(span => span.endMs >= span.startMs), 'span 的结束时间不应早于开始时间')
const toolStep = exported.spans.find(span => span.attributes['dsh.step.tool_calls'] === 1)
assert(toolStep !== undefined && String(toolStep.attributes['dsh.step.first_token']) === 'true',
  '第 2 轮第 1 个 step 应当既发起工具调用、又记到首 token')
assert(exported.metrics.length === 7, `指标应当有 7 个，实际 ${exported.metrics.length}`)
const metric = (name: string): number => {
  const found = exported.metrics.find(item => item.name === name)
  assert(found !== undefined, `导出物里应当有指标 ${name}`)
  return found.value
}
assert(metric('dsh.session.turns') === stats.turns, 'span/metric 侧的 turn 数应当与 sessionStats 一致')
assert(metric('dsh.session.steps') === stats.steps, 'span/metric 侧的 step 数应当与 sessionStats 一致')
assert(metric('gen_ai.usage.output_tokens') === stats.decodeTokens, '输出 token 应当与 sessionStats.decodeTokens 一致')

// ── S8：与 session-stats / token-meter 逐个数字对账 ────────────────────────
console.log('\n=== S8 对账：同一段会话，session-stats vs 遥测侧 ===')
const rows: readonly (readonly [string, string, string, string, string])[] = [
  ['turns', String(stats.turns), '-', String(full.facts.turns), String(cut.facts.turns)],
  ['steps', String(stats.steps), '-', String(full.facts.steps), String(cut.facts.steps)],
  ['输出 token', String(stats.decodeTokens), String(usage.outputTokens), String(full.facts.outputTokens), String(cut.facts.outputTokens)],
  ['输入 token', '（无此字段）', String(usage.uncachedInputTokens), String(full.facts.inputTokens), String(cut.facts.inputTokens)],
  ['事件条数', '（不报）', '-', String(full.facts.events), String(cut.facts.events)],
]
const header = ['指标', 'session-stats', 'token-meter', 'otel 全量', 'otel 截断']
const widths = header.map((title, column) => Math.max(
  displayWidth(title),
  ...rows.map(row => displayWidth(row[column]!)),
))
const pad = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - displayWidth(text)))
console.log(`  ${header.map((title, column) => pad(title, widths[column]!)).join('  ')}`)
for (const row of rows) {
  console.log(`  ${row.map((cell, column) => pad(cell, widths[column]!)).join('  ')}`)
}

console.log('  差在哪：')
console.log('    1. 截断前缀：otel 截断通道只含 FEEDBACK_ONLY 授权到的那一段，会话末段整段缺席；')
console.log('       差额 = full - cut = ' +
  `turns ${full.facts.turns - cut.facts.turns}、steps ${full.facts.steps - cut.facts.steps}、` +
  `输出 ${full.facts.outputTokens - cut.facts.outputTokens}、输入 ${full.facts.inputTokens - cut.facts.inputTokens}。`)
console.log('    2. turns 的口径：sessionStats 数"至少有一个闭合 step 的 turn"（去重 step/end），')
console.log('       遥测侧数"turn/start 与 turn/end 配对成功"——没有 step 的 turn（输入被拒/空输入）')
console.log('       会被遥测侧多算一次；本段会话三个 turn 都有 step，所以两边都是 3。')
console.log('    3. 输入侧：sessionStats 只报 decodeTokens（输出侧），输入侧要看 token-meter 的 tokenUsage；')
console.log('       遥测侧把它拆成 gen_ai.usage.input_tokens（本段会话 ' + full.facts.inputTokens + '）。')
console.log('    4. 时延类（llmMs / toolMs / ttftMs / E2E）：sessionStats 有，遥测侧要用同一口径从 span 时间重算；')
console.log('       数值随真实抖动变化，本脚本只断言 span 时长非负、不打印具体毫秒。')
console.log('    5. contextPressure 是 last-wins：只用导出前缀重算得到的是"截断时刻"的压力，不是会话末值。')

assert(full.facts.turns === stats.turns && full.facts.steps === stats.steps, '全量前缀的 turn/step 数应当与 sessionStats 相等')
assert(full.facts.outputTokens === stats.decodeTokens, '全量前缀的输出 token 应当与 sessionStats.decodeTokens 相等')
assert(full.facts.inputTokens === usage.uncachedInputTokens, '全量前缀的输入 token 应当与 tokenUsage 相等')
assert(cut.facts.turns === 2 && cut.facts.steps === 3, '截断前缀应当只剩 2 个 turn / 3 个 step')
// 夹具的用量是写死的常量：正文 step 96/24、工具 step 120/18。全量 4 个 step 与
// 截断后的 3 个 step 因此可以逐 token 钉住，差出来的正是被截掉的那个 turn。
assert(full.facts.inputTokens === 408 && full.facts.outputTokens === 90, '全量前缀应当是 408 输入 / 90 输出 token')
assert(cut.facts.inputTokens === 312 && cut.facts.outputTokens === 66, '截断前缀应当是 312 输入 / 66 输出 token')
assert(cut.facts.events < full.facts.events, '截断前缀的记录条数必须更少')

const cutExported = await exportTelemetry(cut)
assert(cutExported.spans.length === 6, `截断前缀应当折出 6 个 span（1 + 2 + 3），实际 ${cutExported.spans.length}`)
assert(cutExported.metrics.length === 7, '截断前缀的指标集合与全量相同（只是值更小）')

await collector.close()
await handle.dispose()
await ctx.fiber.dispose()
console.log('\n遥测场景通过：记录 → span/metric → 与 session-stats 的对账全部成立。')

/** 终端显示宽度：CJK 按 2 列算，只为了让表格对齐（不参与任何断言）。 */
function displayWidth(text: string): number {
  let width = 0
  for (const char of text) width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(char) ? 2 : 1
  return width
}
