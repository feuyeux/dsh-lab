/**
 * telemetry.test.ts —— 遥测投影与记录解析的离线断言。
 *
 * 这里不做网络、不装配 cordis：合成的事件序列就是"导出的那份记录"，
 * 用来钉住三件事：
 *   1. 记录 content 到事件的还原边界（seq/time/type 缺一即抛）；
 *   2. span 树的形状（session ⊃ turn ⊃ step）与属性口径；
 *   3. 与 sessionStats 的两处口径差：turn 的计数依据、token 只认已提交消息。
 * 端到端（真通道 + 真 collector + 内存 exporter）在 src/telemetry.ts。
 *
 * 出题意图：把遥测侧最容易被悄悄改坏的边界离线钉住——记录信封缺字段即抛、
 *   span 树的父子形状、以及与 sessionStats 的两处口径差。
 * 知识点锚点：[K12] [K14]（编号见 README「0 知识点清单」）
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { decodeOtlpBody, flattenOtlpPayload } from './telemetry-collector.ts'
import { eventFromContent, foldTelemetry } from './telemetry-projection.ts'
import type { ProjectedEvent } from './telemetry-projection.ts'

/** 合成一条导出侧事件：seq/time/type/data 四件齐全。 */
function event(seq: number, time: number, type: string, data: unknown): ProjectedEvent {
  return { seq, time, type, data: data as Record<string, unknown> }
}

/** 合成一段打包的 text-delta 流（time0 是首 chunk 时间）。 */
function textRun(time0: number): unknown {
  return [{ type: 'text-chunks', time0, index: 0, dt: [], texts: ['x'] }]
}

/** 一段最小会话：1 个 turn / 1 个 step / 一条已提交消息。 */
function oneStepSession(): ProjectedEvent[] {
  return [
    event(0, 1000, 'turn/start', { turn: 1 }),
    event(1, 1010, 'step/start', { turn: 1, step: 1 }),
    event(2, 1200, 'assistant/message', {
      turn: 1, step: 1,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 },
      stream: textRun(1050),
    }),
    event(3, 1210, 'step/end', { turn: 1, step: 1 }),
    event(4, 1300, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

test('eventFromContent 还原事件信封，缺 seq/time/type 直接抛', () => {
  const restored = eventFromContent(JSON.stringify({ seq: 7, time: 1000, type: 'turn/start', data: { turn: 1 } }))
  assert.deepEqual(restored, { seq: 7, time: 1000, type: 'turn/start', data: { turn: 1 } })
  // data 缺席时当空对象，不让调用方每处都判空。
  assert.deepEqual(eventFromContent(JSON.stringify({ seq: 1, time: 2, type: 'x' })).data, {})
  assert.throws(() => eventFromContent(JSON.stringify({ seq: 1, time: 2 })), /缺 seq\/time\/type/)
  assert.throws(() => eventFromContent(JSON.stringify([])), /不是对象/)
})

test('foldTelemetry 折出 session ⊃ turn ⊃ step 三层 span', () => {
  const view = foldTelemetry(oneStepSession(), 'lab-otel')
  assert.deepEqual(view.spans.map(span => span.name), ['dsh.session', 'dsh.turn', 'dsh.step'])
  // 父子关系：turn 挂根，step 挂 turn。
  assert.equal(view.spans[0]!.parent, null)
  assert.equal(view.spans[1]!.parent, 0)
  assert.equal(view.spans[2]!.parent, 1)
  // 时间轴取事件自身的时间戳，不是折叠函数的耗时。
  assert.equal(view.spans[0]!.startMs, 1000)
  assert.equal(view.spans[0]!.endMs, 1300)
  assert.equal(view.spans[2]!.startMs, 1010)
  assert.equal(view.spans[2]!.endMs, 1210)
  // 关键属性：根上有条数与 provider，step 上有用量与首 token 标记。
  assert.equal(view.spans[0]!.attributes['dsh.session.events'], 5)
  assert.equal(view.spans[0]!.attributes['gen_ai.provider.name'], 'lab-otel')
  assert.equal(view.spans[1]!.attributes['dsh.turn.reason'], 'completed')
  assert.equal(view.spans[2]!.attributes['gen_ai.usage.input_tokens'], 10)
  assert.equal(view.spans[2]!.attributes['gen_ai.usage.output_tokens'], 5)
  assert.equal(view.spans[2]!.attributes['dsh.step.first_token'], true)
})

test('foldTelemetry 的指标：turn/step/tool-call 与 token 三条累计', () => {
  const view = foldTelemetry(oneStepSession(), 'lab-otel')
  const byName = Object.fromEntries(view.metrics.map(metric => [metric.name, metric.value]))
  assert.deepEqual(byName, {
    'dsh.session.events': 5,
    'dsh.session.turns': 1,
    'dsh.session.steps': 1,
    'dsh.session.tool_calls': 0,
    'gen_ai.usage.input_tokens': 10,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.usage.cache_read_tokens': 3,
  })
})

test('foldTelemetry 的 turn 口径：没有 step 的 turn 也计入（sessionStats 不计）', () => {
  // 第 2 个 turn 开了又关，一条 step 都没有：输入被拒 / 空输入的真实形态。
  const view = foldTelemetry([
    ...oneStepSession(),
    event(5, 2000, 'turn/start', { turn: 2 }),
    event(6, 2010, 'turn/end', { turn: 2, reason: { kind: 'rejected' } }),
  ], 'lab-otel')
  assert.equal(view.facts.turns, 2)
  assert.equal(view.facts.steps, 1)
  // 这正是与 sessionStats 的差：它按 step/end 去重数 turn，只会有 1。
  assert.equal(view.spans.filter(span => span.name === 'dsh.turn').length, 2)
  assert.equal(view.spans.find(span => span.attributes['dsh.turn.index'] === 2)?.attributes['dsh.turn.steps'], 0)
})

test('foldTelemetry 只从已提交的 assistant/message 累计 token，attempt 只贡献首 token', () => {
  const view = foldTelemetry([
    event(0, 1000, 'turn/start', { turn: 1 }),
    event(1, 1010, 'step/start', { turn: 1, step: 1 }),
    // 重试前的失败流：有 chunk，没有 usage——记录条数 +1，token 不动。
    event(2, 1100, 'assistant/attempt', { turn: 1, step: 1, stream: textRun(1050) }),
    event(3, 1200, 'assistant/message', {
      turn: 1, step: 1,
      usage: { inputTokens: 7, outputTokens: 4 },
      stream: textRun(1150),
    }),
    event(4, 1210, 'step/end', { turn: 1, step: 1 }),
    event(5, 1300, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ], 'lab-otel')
  assert.equal(view.facts.events, 6)
  assert.equal(view.facts.inputTokens, 7)
  assert.equal(view.facts.outputTokens, 4)
  assert.equal(view.facts.cacheReadTokens, 0)
  assert.equal(view.spans.find(span => span.name === 'dsh.step')?.attributes['dsh.step.first_token'], true)
})

test('flattenOtlpPayload 摊平 OTLP/JSON，decodeOtlpBody 解 gzip', () => {
  const payload = {
    resourceLogs: [{
      resource: { attributes: [{ key: 'dsh.capture', value: { stringValue: 'full' } }] },
      scopeLogs: [{
        scope: { name: 'demo.scope', version: '0.2.0' },
        logRecords: [
          {
            eventName: 'session-log',
            attributes: [
              { key: 'sessionId', value: { stringValue: 's-1' } },
              { key: 'dsh.event.type', value: { stringValue: 'turn/start' } },
              { key: 'content', value: { stringValue: JSON.stringify({ seq: 1, time: 5, type: 'turn/start', data: { turn: 1 } }) } },
            ],
          },
          {
            eventName: 'session-log',
            attributes: [
              { key: 'sessionId', value: { stringValue: 's-1' } },
              { key: 'content', value: { stringValue: JSON.stringify({ seq: 2, time: 9, type: 'turn/end', data: { turn: 1 } }) } },
            ],
          },
        ],
      }],
    }],
  }
  const records = flattenOtlpPayload(payload)
  assert.equal(records.length, 2)
  assert.equal(records[0]!.capture, 'full')
  assert.equal(records[0]!.scope, 'demo.scope')
  assert.equal(records[0]!.eventName, 'session-log')
  assert.equal(records[0]!.sessionId, 's-1')
  assert.equal(records[0]!.eventType, 'turn/start')

  // 记录能直接喂回投影：两跳拼起来就是"collector 收到的东西 = 会话事件"。
  const view = foldTelemetry(records.map(record => eventFromContent(record.content)), 'lab-otel')
  assert.equal(view.facts.turns, 1)
  assert.equal(view.facts.events, 2)

  assert.equal(JSON.parse(decodeOtlpBody(gzipSync(Buffer.from(JSON.stringify(payload))), 'gzip')).resourceLogs.length, 1)
  assert.equal(JSON.parse(decodeOtlpBody(Buffer.from(JSON.stringify(payload)), undefined)).resourceLogs.length, 1)
  // 不认识的形状不炸：摊平空载荷返回空数组。
  assert.deepEqual(flattenOtlpPayload({}), [])
  assert.deepEqual(flattenOtlpPayload(null), [])
})
