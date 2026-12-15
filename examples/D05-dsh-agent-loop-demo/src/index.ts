/**
 * dsh-agent-loop-demo —— Agent 循环干预，全部离线（脚本化 LlmAdapter，不需要 key）：
 *   S1 脚本化适配器驱动真实 turn：观察 turn/step 边界与工具执行；
 *   S2 agent/turn-stopping 时 steer：turn 续跑一个 step；
 *   S3 三条 inbox 通道：followup / steer / inject 与"只入队不唤醒"；
 *   S4 取消：空闲幂等、keepInbox 语义、在途 turn 的真实中止；
 *   S5 agent/status 现场事件；
 *   S6 五个 agent 事件观察点：created / pre-step / request / request-error / disposed。
 * 关键认识：不要自己写循环——只往 inbox 塞消息，推进完全由 dsh-agent-loop 负责。
 * word-count 工具与脚本化适配器在 cordis.patch.yml 里声明，全程在位。
 * Node 与 Bun 双运行时：不挂 ptc/subprocess，无需任何 Bun 补丁。
 *
 * 出题意图：把「不写循环也能干预 agent 循环」拆成六段离线实证的场景——观察、续跑、排队、取消
 *   各占一段，让学习者看到「推进归 dsh-agent-loop、宿主只往 inbox 塞消息并听事件」这条纪律。
 * 知识点锚点：[K1] [K2] [K3] [K4] [K5] [K6] [K7] [K8] [K12]（编号见 README「0 知识点清单」）
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')

const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

const ctx = await boot(
  'dsh-agent-loop-demo', CONFIG,
  loadOverlayPatches('dsh-agent-loop-demo', PATCH),
  undefined, BASE_URL,
)

function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}

const userMsg = (text: string) =>
  createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

const suffix = Date.now().toString(36)
/** S1 实测出的「无 steer 的 turn 走几步」——S2 拿它做对照，不再写死。 */
let baselineSteps = 0
// [K12] 模型路由走 agentOptions，不在 meta 里：meta 只接受 { cwd }，
// provider/model 必须放 agentOptions，否则 agent 找不到脚本化适配器的路由。
const makeAgent = (tag: string, model: string) =>
  ctx.agents.create({
    sessionId: SessionId(`agent-loop-${tag}-${suffix}`),
    meta: { cwd: process.cwd() },
    // 模型路由走 agentOptions，不在 meta 里（meta 只接受 { cwd }）。
    agentOptions: { provider: 'lab-scripted', model },
  })

// word_count 工具与脚本化适配器由 patch 清单声明，boot 后已在位。

// ── S1：脚本化适配器驱动真实 turn ──────────────────────────────────────────
console.log('\n=== S1 脚本化 turn：turn/step 边界 ===')
{
  const handle = await makeAgent('s1', 's1')
  const agent = handle.agent
  const boundaries: string[] = []
  let toolCalls = 0
  let assistantMessages = 0
  const off = ctx.on('session/event', (session, event) => {
    if (String(session.id) !== String(agent.id)) return
    // [K1] turn/step 边界是会话日志里的真实事件：driver 把 turn/start、step/start、
    // step/end、turn/end 都写进 session/event，观察者只是把它们挑出来按序排好。
    if (['turn/start', 'turn/end', 'step/start', 'step/end'].includes(event.type)) boundaries.push(event.type)
    if (event.type === 'tool/call') toolCalls += 1
    if (event.type === 'assistant/message') assistantMessages += 1
  })
  agent.followup(userMsg('统计一下这段文本的词数'))
  await agent.whenIdle()
  off()
  console.log(`边界事件：${boundaries.join(' → ')}`)
  console.log(`tool/call × ${toolCalls}，assistant/message × ${assistantMessages}`)
  baselineSteps = boundaries.filter(t => t === 'step/start').length
  console.log(`step/start × ${baselineSteps}（工具步 + 回答步）`)
  assert(boundaries[0] === 'turn/start' && boundaries.at(-1) === 'turn/end', 'turn 边界不完整')
  assert(boundaries.filter(t => t === 'step/start').length === 2, '应当恰好两个 step（工具步 + 回答步）')
  assert(toolCalls === 1 && assistantMessages >= 1, '工具调用或助手消息缺失')
  await handle.dispose()
}

// ── S2：turn-stopping 时 steer 续跑 ────────────────────────────────────────
console.log('\n=== S2 turn-stopping 时 steer ===')
{
  const handle = await makeAgent('s2', 's2')
  const agent = handle.agent
  let steered = false
  let steps = 0
  const offEvent = ctx.on('session/event', (session, event) => {
    if (String(session.id) === String(agent.id) && event.type === 'step/start') steps += 1
  })
  // [K2] turn-stopping 是 turn 即将结束时的检查点（serial 事件，payload 由融合分发器注入 agent）：
  // 此刻 steer 会往 next-step 塞一条消息，driver 检查 inbox 非空 → 再走一个 step。
  // 续跑窗口只有这一个——别的时机 steer 只是普通入队。
  const offStopping = ctx.on('agent/turn-stopping', (payload) => {
    if (payload.agent !== agent || steered) return
    steered = true
    console.log(`turn ${payload.turn} 即将结束，steer 注入续跑消息`)
    agent.steer(userMsg('再补一句：这句话是 steer 注入的。'))
  })
  agent.followup(userMsg('说一句话'))
  await agent.whenIdle()
  offStopping()
  offEvent()
  console.log(`steer 触发：${steered}，本 turn 共 ${steps} 个 step（S1 无 steer 时实测 ${baselineSteps} 个）`)
  assert(steered && steps === 3, 'steer 应当让 turn 多走一个 step')
  await handle.dispose()
}

// ── S3：三条 inbox 通道 ────────────────────────────────────────────────────
console.log('\n=== S3 inbox 三通道：followup / steer / inject ===')
{
  const handle = await makeAgent('s3', 's3')
  const agent = handle.agent
  console.log(`初始：next-turn ${agent.inbox.nextTurn.length} 条，next-step ${agent.inbox.nextStep.length} 条`)
  // [K3] inbox 三条通道是同一 send 的三种包装：followup=send(next-turn,true)、
  // steer=send(next-step,true)、inject=send(next-step,false)；wakeup=false 只入队不唤醒——
  // inbox 是持久化待办，不是即时调用。
  agent.send(userMsg('排队但不唤醒'), 'next-turn', false)
  console.log(`send(next-turn, wakeup=false) 后：next-turn ${agent.inbox.nextTurn.length} 条，status=${agent.status}`)
  assert(agent.inbox.nextTurn.length === 1 && agent.status === 'idle', 'wakeup=false 不应唤醒 driver')
  // inject = send(next-step, false)：同样只入队；steer = send(next-step, true) 会唤醒。
  agent.inject(userMsg('下一步边界再消费'))
  console.log(`inject 后：next-step ${agent.inbox.nextStep.length} 条，status=${agent.status}`)
  assert(agent.inbox.nextStep.length === 1 && agent.status === 'idle', 'inject 不应唤醒 driver')
  agent.inbox.clear()
  console.log(`clear 后：next-turn ${agent.inbox.nextTurn.length} 条，next-step ${agent.inbox.nextStep.length} 条`)
  assert(agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0, 'clear 未清空')
  await handle.dispose()
}

// ── S4：取消（空闲幂等 + keepInbox + 在途中止）─────────────────────────────
console.log('\n=== S4 取消在途工作 ===')
{
  const handle = await makeAgent('s4', 's4')
  const agent = handle.agent
  // [K4] cancel 在空闲态幂等：连按两次不报错；默认先清空 inbox，keepInbox 只中止不清。
  agent.cancel({ kind: 'user' })
  agent.cancel({ kind: 'user' })
  console.log(`空闲时连续 cancel 不报错，status=${agent.status}`)
  agent.send(userMsg('会被默认取消清掉'), 'next-turn', false)
  agent.cancel({ kind: 'user' })
  console.log(`默认 cancel 清空 inbox：剩 ${agent.inbox.nextTurn.length} 条`)
  assert(agent.inbox.nextTurn.length === 0, '默认 cancel 应当清空 inbox')
  agent.send(userMsg('keepInbox 保留'), 'next-turn', false)
  agent.cancel({ kind: 'user' }, { keepInbox: true })
  console.log(`keepInbox cancel 保留排队：剩 ${agent.inbox.nextTurn.length} 条`)
  assert(agent.inbox.nextTurn.length === 1, 'keepInbox 应当保留排队工作')
  agent.inbox.clear()
  await handle.dispose()

  // 在途取消：hang 路由的 stream 挂起等待 signal，cancel 真实中止一个进行中的 turn。
  const hangHandle = await makeAgent('s4-hang', 'hang')
  const hangAgent = hangHandle.agent
  let turnEndReason = ''
  const offEvent = ctx.on('session/event', (session, event) => {
    if (String(session.id) !== String(hangAgent.id) || event.type !== 'turn/end') return
    turnEndReason = (event.data as { reason?: { kind?: string } }).reason?.kind ?? '?'
  })
  const running = new Promise<void>((resolveRunning) => {
    const offStatus = ctx.on('agent/status', (payload) => {
      if (payload.agent === hangAgent && payload.status === 'running') {
        offStatus()
        resolveRunning()
      }
    })
  })
  hangAgent.followup(userMsg('这个请求会一直挂起'))
  await running
  console.log(`turn 已在途：status=${hangAgent.status}`)
  // [K5] 在途取消是真中止：cause 沿 signal 传到适配器，driver 把 turn 收尾记成 aborted。
  hangAgent.cancel({ kind: 'user' })
  await hangAgent.whenIdle()
  offEvent()
  console.log(`cancel 后：status=${hangAgent.status}，turn/end reason=${turnEndReason}`)
  assert(hangAgent.status === 'idle' && turnEndReason === 'aborted', '在途取消应当以 aborted 收尾')
  await hangHandle.dispose()
}

// ── S5：agent/status 现场事件 ──────────────────────────────────────────────
console.log('\n=== S5 agent/status 事件 ===')
{
  const handle = await makeAgent('s5', 's5')
  const agent = handle.agent
  const statuses: string[] = []
  // [K6] agent/status 的 emit 侧只传 { status }；融合分发器把 agent 主体注入 payload，
  // 所以根 ctx 上的监听器用 payload.agent === agent 过滤即可，subject 与 scope 不会分叉。
  const off = ctx.on('agent/status', (payload) => {
    if (payload.agent === agent) statuses.push(payload.status)
  })
  console.log(`初始 status：${agent.status}`)
  agent.followup(userMsg('跑一个完整 turn'))
  await agent.whenIdle()
  off()
  console.log(`status 变化：${statuses.join(' → ')}`)
  assert(statuses.join(' → ') === 'running → idle', '一个完整 turn 应当产生 running → idle')
  await handle.dispose()
}

// ── S6：五个 agent 事件观察点 ──────────────────────────────────────────────
console.log('\n=== S6 agent 事件五连：created / pre-step / request / request-error / disposed ===')
{
  const tag = 'agent-loop-s6-'
  const mine = (agent: { id: unknown }) => String(agent.id).startsWith(tag)
  const created: { id: string; source: string; signal: string }[] = []
  const preSteps: { turn: number; step: number; messages: number; route: string }[] = []
  const requests: { turn: number; step: number; route: string; maxTokens: string }[] = []
  const requestErrors: { turn: number; step: number; provider: string; code: string; retryPolicy: string }[] = []
  const disposed: string[] = []

  // 五个监听器全部在 create 之前注册：created 是 serial，漏挂就再也补不上。
  // 根 ctx 收全量事件，payload.agent 由融合分发器注入，按 id 前缀过滤即可。
  // [K7] 五个 agent 事件各有模式：created 是 serial（漏挂就补不上）、pre-step / request /
  // request-error 是 waterfall、disposed 是 emit；payload.agent 都由融合分发器注入。
  const offCreated = ctx.on('agent/created', (payload) => {
    if (!mine(payload.agent)) return undefined
    created.push({
      id: String(payload.agent.id),
      source: payload.source,
      signal: payload.signal === undefined ? '未提供' : payload.signal.aborted ? '已中止' : '未中止',
    })
    return undefined
  })

  // [K7] agent/pre-step 是 waterfall：next() 交回默认决策（enter + 原消息），观察不改写。
  const offPreStep = ctx.on('agent/pre-step', async (payload, next) => {
    if (mine(payload.agent)) {
      preSteps.push({
        turn: payload.turn,
        step: payload.step,
        messages: payload.messages.length,
        route: `${payload.modelSelection.provider}/${payload.modelSelection.model}`,
      })
    }
    return next() // 观察不改写：默认决策（enter + 原消息）原样交回。
  })

  // [K7] agent/request 是 waterfall 但已标 @deprecated：next() 给出本 step 冻结的调用配置，
  // 原样返回、一个字段都不改——只观察不拦截。
  const offRequest = ctx.on('agent/request', async (payload, next) => { // check-deprecated:allow
    const config = await next()
    if (mine(payload.agent)) {
      requests.push({
        turn: payload.turn,
        step: payload.step,
        route: `${config.provider}/${config.model}`,
        maxTokens: config.maxTokens === undefined ? '未设' : String(config.maxTokens),
      })
    }
    return config
  })

  // [K7] agent/request-error 是 waterfall：返回 undefined 即不接管恢复，失败保持终局。
  const offRequestError = ctx.on('agent/request-error', async (payload, next) => {
    if (mine(payload.agent)) {
      requestErrors.push({
        turn: payload.turn,
        step: payload.step,
        provider: payload.provider,
        code: payload.failure.code,
        retryPolicy: payload.retryPolicy === undefined
          ? '未声明'
          : payload.retryPolicy.mode === 'normal'
            ? `normal/maxRetries=${payload.retryPolicy.maxRetries}`
            : 'always',
      })
    }
    return next() // 返回 undefined：不接管恢复，失败保持终局（turn/end reason=error）。
  })

  // [K7] agent/disposed 是 emit：只通知不拦截，agent 销毁时触发。
  const offDisposed = ctx.on('agent/disposed', (payload) => {
    if (mine(payload.agent)) disposed.push(String(payload.agent.id))
  })

  // 第一段：普通路由跑完整 turn（两个 step → pre-step/request 各两次）。
  const ok = await makeAgent('s6', 's6')
  ok.agent.followup(userMsg('跑一个完整 turn，让 pre-step 与 request 成对出现'))
  await ok.agent.whenIdle()
  await ok.dispose()

  // 第二段：fail 路由让第一个请求就失败（一次 pre-step + 一次 request + 一次 request-error）。
  const bad = await makeAgent('s6-fail', 'fail')
  bad.agent.followup(userMsg('这个请求会失败，交给 agent/request-error'))
  await bad.agent.whenIdle()
  await bad.dispose()

  // [K8] 根 ctx 上的监听器不随 agent dispose 销毁：必须拿 off 句柄手动解除，
  // 否则 S2 的 steer 与 S6 的 created 都会泄漏到后面的场景。
  offCreated()
  offPreStep()
  offRequest()
  offRequestError()
  offDisposed()

  for (const item of created) console.log(`created → id=${item.id}，source=${item.source}，signal=${item.signal}`)
  for (const item of preSteps) console.log(`pre-step → turn=${item.turn}，step=${item.step}，messages=${item.messages}，路由=${item.route}`)
  for (const item of requests) console.log(`request → turn=${item.turn}，step=${item.step}，路由=${item.route}，maxTokens=${item.maxTokens}`)
  for (const item of requestErrors) console.log(`request-error → turn=${item.turn}，step=${item.step}，provider=${item.provider}，code=${item.code}，retryPolicy=${item.retryPolicy}`)
  for (const id of disposed) console.log(`disposed → id=${id}`)

  assert(created.length === 2, 'agent/created 应在两次 create 时各触发一次')
  assert(created.every(item => item.source === 'startup' && item.signal === '未中止'), 'agent/created 的 source/signal 不符')
  assert(preSteps.length === 3 && requests.length === 3, '两个 turn 共 3 个 step，pre-step 与 request 各 3 次')
  assert(
    preSteps.every((item, index) => item.turn === requests[index]?.turn && item.step === requests[index]?.step),
    'pre-step 与 request 应当对同一步成对出现',
  )
  assert(requestErrors.length === 1 && requestErrors[0]?.code === 'RATE_LIMIT', 'request-error 应观察到一次 RATE_LIMIT')
  // 适配器不 override providerRetryPolicy → LlmRuntime 补默认 normal 策略（maxRetries=5）。
  assert(requestErrors[0]?.retryPolicy === 'normal/maxRetries=5', '未声明策略时应落到默认 normal/maxRetries=5')
  assert(disposed.length === 2 && disposed.join() === created.map(item => item.id).join(), 'disposed 应与 created 一一对应')
}

await ctx.fiber.dispose()
console.log('\nAGENT_LOOP_OK')