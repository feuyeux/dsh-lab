/**
 * dsh-session-demo —— 会话日志八景，全部离线（脚本化适配器播种真实 turn）：
 *   S1 append-only 事件流的结构与 seq 不变量；
 *   S2 JSONL 落盘（flush 后文件真实出现，肉眼可读）；
 *   S3 live-preferred 会话列表；
 *   S4 标题投影（首条人类消息的规则回退）；
 *   S5 模型可见历史（日志折叠后模型实际收到的消息）；
 *   S6 从日志恢复（dispose → resume，身份与事件守恒）；
 *   S7 会话格式迁移链 v0 → v1 → v2 → v3 → v4（逐级打印版本与事件数，
 *      最终由当前 session 服务自己打开迁移后的日志）；
 *   S8 session-telemetry 后端（内存实现，跑一个 turn 后收集外发遥测并逐条断言）。
 * 会话日志是 dsh 的唯一事实来源：turn/step、消息、工具调用与结果全在同一条事件流里。
 * word-count 工具、脚本化适配器与内存遥测后端在 cordis.patch.yml 里声明，全程在位。
 * Node 与 Bun 双运行时：不挂 ptc/subprocess，无需任何 Bun 补丁。
 *
 * 出题意图：把「会话日志是唯一事实来源」这句口号拆成六个可验证的观察面——写入
 *   （append-only、seq 稠密）、落盘（flush 是唯一耐久性检查点）、读取（live 与 persisted
 *   两个独立标志）、投影（标题与模型可见历史）、重建（resume 只增不减）、代际（迁移链逐级跑通
 *   v0→v4）；再加一条部署侧接缝（session-telemetry）。学完之后应当能自己回答：
 *   「一个字节的会话信息落在哪、谁把它写下去、谁把它读出来」。
 * 知识点锚点：[K1] append-only + seq 稠密 ｜ [K2] flush 是唯一耐久性检查点 ｜
 *   [K3] live/persisted 两个独立标志 ｜ [K4] 标题是日志的投影 ｜ [K5] 模型可见历史是日志的投影 ｜
 *   [K6] resume 是重建不是读取
 */
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query-sqlite'
import {
  assert,
  bootHarness,
  HOME,
  ROOT,
  runtimeLabel,
  userMessage,
} from './harness.ts'
import { runFormatMigrationScenario } from './scenarios/format-migration.ts'
import { runTelemetryScenario } from './scenarios/telemetry.ts'

console.log(`runtime = ${runtimeLabel()}`)

// 会话语料是上一次运行留下的：先清空，保证 S3 的「语料会话数」跨次可复现。
rmSync(resolve(HOME, 'sessions'), { recursive: true, force: true })

const ctx = await bootHarness()

// word_count 工具、脚本化适配器与内存遥测后端由 patch 清单声明，boot 后已在位。

// 播种一条真实 turn：脚本第 1 步调 word_count，第 2 步给最终回答。
const sessionId = SessionId(`session-demo-${Date.now().toString(36)}`)
const handle = await ctx.agents.create({
  sessionId,
  meta: { cwd: process.cwd() },
  agentOptions: { provider: 'lab-scripted', model: 'seed' },
})
const agent = handle.agent
agent.followup(userMessage('统计一下这段文本的词数'))
await agent.whenIdle()

// ── S1：日志结构与 seq 不变量 ──────────────────────────────────────────────
console.log('\n=== S1 日志结构与 seq 不变量 ===')
const snapshot = await ctx.sessionQuery.readSession(sessionId)
console.log(`事件数：${snapshot.events.length}`)
const types = new Map<string, number>()
for (const event of snapshot.events) types.set(event.type, (types.get(event.type) ?? 0) + 1)
console.log(`类型分布：${[...types].map(([type, count]) => `${type}×${count}`).join(', ')}`)
// [K1] 会话日志是唯一事实来源：append-only，seq 从 0 开始逐条 +1、稠密无空洞。
// turn/step 边界、消息、工具调用与结果全在这同一条流里，没有任何「另一张表」参与。
assert(snapshot.events.every((event, index) => event.seq === index), 'seq 必须从 0 开始连续递增')
console.log('seq 连续性校验通过（从 0 开始逐条 +1）')
assert(types.has('turn/start') && types.has('tool/call') && types.has('assistant/message'), '播种 turn 的事件不完整')

// ── S2：JSONL 落盘 ─────────────────────────────────────────────────────────
console.log('\n=== S2 JSONL 落盘 ===')
// [K2] flush 是唯一耐久性检查点：append 本身不做 I/O，读存储之前必须先 flush；
// 必须走 ctx.sessions.flush(session) 这个入口，不要裸发 ctx.parallel('session/flush', …)。
const flushed = await ctx.sessions.flush(agent.session)
console.log(`sessions.flush 返回：${flushed}`)
// 落盘文件在 .dsh-home/sessions 下按项目目录组织；递归找出本会话的 JSONL。
function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (entry.name.endsWith('.jsonl')) out.push(full)
  }
  return out
}
const files = walk(resolve(HOME, 'sessions'))
const mine = files.find(file => readFileSync(file, 'utf8').includes(String(sessionId)))
if (mine === undefined) throw new Error('断言失败：flush 之后应当找到本会话的 JSONL 文件')
const lines = readFileSync(mine, 'utf8').trim().split('\n')
console.log(`落盘文件：${relative(ROOT, mine)}（${lines.length} 行）`)
const firstRecord = JSON.parse(lines[0]!) as { type?: string; event?: { type?: string } }
console.log(`首行记录类型：${firstRecord.type ?? firstRecord.event?.type ?? '(见文件)'}`)
assert(lines.length >= snapshot.events.length, '落盘行数不应少于事件数')

// ── S3：live-preferred 会话列表 ────────────────────────────────────────────
console.log('\n=== S3 live-preferred 会话列表 ===')
const records = await ctx.sessionQuery.listSessions()
const record = records.find(row => String(row.header.id) === String(sessionId))
if (record === undefined) throw new Error('断言失败：会话应当出现在列表里')
console.log(`语料会话数：${records.length}（live ${records.filter(row => row.live).length} 条）`)
// [K3] live 与 persisted 是两个独立标志：live = 本进程持有它的 agent，persisted = 后端盘上有文件。
// 刚建未 flush 是 live=true / persisted=false；列表优先显示 live 版本（live-preferred）。
console.log(`本会话：live=${record.live} persisted=${record.persisted}`)
assert(record.live && record.persisted, '在位且已 flush 的会话应当 live 且 persisted')

// ── S4：标题投影（规则回退）────────────────────────────────────────────────
console.log('\n=== S4 标题投影 ===')
// 不挂 session-title-llm：标题来自首条人类消息的规则回退（fallbackMaxWords/Bytes）。
// [K4] 标题是日志的投影：没有 title-llm 时回退首条人类消息（规则折叠，不是另存一份标题）。
const title = await ctx.sessionQuery.readTitle(sessionId)
console.log(`当前标题：${title?.title ?? '(尚无)'}`)
assert(title !== undefined && title.title.length > 0, '规则回退应当产生标题')

// ── S5：模型可见历史 ───────────────────────────────────────────────────────
// 「模型可见历史」= 日志按 surfaceOp 折叠后的模型可见消息序列；它不是日志的过滤副本。
// 三层要分清：日志是 append-only 事件流（唯一事实来源）；可见历史是下一次请求要发的
// 消息序列；渲染视图是 D07 那种把可见历史逐条打印出来的层——本场景只数条数，不做渲染。
// readSurface 先对整条日志做一次 foldSurface 校验（seq 稠密、surfaceOp 合法、
// 替换端点与引用完整），再按 model-history 顺序返回当前仍可见的事件。
// 只有四类消息事件能进可见历史：system/message、user/message、assistant/message、
// tool/result。turn/start、step/*、request/* 是运行时记账，只留在日志里；
// tool/call 也不是可见历史节点，但它的信息没丢——调用名与参数以 tool-call 内容块
// 嵌在对应的 assistant/message 里，模型靠它把工具结果对上号。
// 压缩/裁剪用 { op: 'replace', startSeq, endSeq } 遮蔽旧条目，原始事件仍留在日志中
// 供审计——可见历史只隐藏「模型将看到的」，不删除「日志里记过的」。也正因如此，它
// 按 model-history 顺序排列、节点 seq 不一定单调，不能当聊天记录用（人回看要看到
// 被压缩掉的消息，上游为此另给了 isAppendSurfaceEvent() 作 transcript 素材）。
console.log('\n=== S5 模型可见历史 ===')
// [K5] 模型可见历史是日志的投影：readSurface 把日志折成模型可见消息序列，是「历史进入下一次请求」的原料。
// turn/start、step/*、tool/call、request/* 都是运行时记账，不进可见历史；tool/result 进（模型要看结果）。
const surface = await ctx.sessionQuery.readSurface(sessionId)
// 返回值：session 是 header 克隆；events 是当前可见历史的节点（模型历史顺序，不是 seq 顺序）；
// capturedThroughSeq 是本次观察覆盖到的最大 seq；inheritedEventCount 是 fork 继承的前缀条数。
const surfaceTypes = new Map<string, number>()
for (const event of surface.events) surfaceTypes.set(event.type, (surfaceTypes.get(event.type) ?? 0) + 1)
console.log(`可见历史节点：${surface.events.length} 个（${[...surfaceTypes].map(([type, count]) => `${type}×${count}`).join(', ')}）`)
// 17 条日志事件折成 5 个节点：system 提示词 + 用户提问 + 两轮 assistant 回复 + 一条工具结果。
// 两轮 assistant 是因为第一步先调 word_count，拿到 tool/result 后第二步才给最终回答。
assert(surface.events.length > 0, '跑过真实 turn 的会话可见历史不应为空')
assert(!surfaceTypes.has('turn/start') && !surfaceTypes.has('tool/call'), '边界与调用事件不进可见历史')

// ── S6：从日志恢复 ─────────────────────────────────────────────────────────
console.log('\n=== S6 从日志恢复 ===')
const before = snapshot.events.length
await handle.dispose()
// [K6] resume 是重建而不是读取：加载日志、重放事件、在原身份上重建 agent 与全部投影，
// 再追加一条恢复锚点。因为锚点是追加的，判据是「事件数 >= 恢复前 且 身份一致」，不是相等。
const resumed = await ctx.agents.resume({ resumeSessionId: sessionId })
try {
  const after = await ctx.sessionQuery.readSession(sessionId)
  console.log(`恢复后 agent 身份：${resumed.agent.id}（原 ${sessionId}）`)
  console.log(`事件数：恢复前 ${before} → 恢复后 ${after.events.length}`)
  assert(String(resumed.agent.id) === String(sessionId), '恢复出的 agent 身份应当与原会话一致')
  assert(after.events.length >= before, '恢复不应丢事件')
} finally {
  await resumed.dispose()
}

// ── S7：会话格式迁移链 v0 → v4 ────────────────────────────────────────────
await runFormatMigrationScenario(ctx)

// ── S8：session-telemetry 后端 ─────────────────────────────────────────────
const telemetry = await runTelemetryScenario(ctx)

await ctx.fiber.dispose()
// 协调器的 dispose 会先补 ops shutdown 标记，再 await 后端的 shutdown()。
console.log(`遥测后端 shutdown() 被协调器 await：${telemetry.backend.shutdowns} 次`)
assert(telemetry.backend.shutdowns === 1, '整树 dispose 时遥测后端应当收到恰好一次 shutdown()')
console.log('\nSESSION_DEMO_OK')
