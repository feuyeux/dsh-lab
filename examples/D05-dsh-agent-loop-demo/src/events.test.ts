/**
 * events.test.ts —— D05 的 S6 验收：TODO §3 点名的五个 agent 事件观察点。
 *
 * 每个用例自己 boot 一棵最小树（与 src/index.ts 同一份 cordis.patch.yml），
 * 断言只对着源码里可观察的承诺：
 *   - agent/created 是 serial，create 之前挂上监听才收得到，payload 带 source 与 signal
 *     （core/agent/src/index.ts:545-570 announce）；
 *   - agent/disposed 是 emit，handle.dispose() 后一次，payload.agent 就是被移除的那个
 *     （core/agent/src/index.ts:470-537 enter/detach）；
 *   - agent/pre-step 是 waterfall，每个 step 一次，messages 是刚从 inbox 认领的那批
 *     （core/agent-loop/src/agent.ts:288-317 preStep）；
 *   - agent/request 是 waterfall，每个 step 一次；本演示只 next() 后原样返回，不改写
 *     （core/agent-loop/src/agent.ts:637-647 prepareRequest）；
 *   - agent/request-error 是 waterfall，失败尝试一次；返回 undefined 即不接管恢复，
 *     turn 以 error 收尾且不重试（core/agent-loop/src/agent.ts:549-568）。
 *
 * 「只观察不改写」是断言而不是口号：request 用例拿到的是冻结配置且 turn 正常 completed；
 * pre-step 用例拿到默认决策后工具步真实执行。
 *
 * @module dsh-lab/d05/events.test
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

const NAME = 'dsh-agent-loop-demo'
const RUN = Date.now().toString(36)
let serial = 0

/** 每个用例一棵干净的最小树；结束（含断言失败）时一定 dispose。 */
async function withLoop(run: (ctx: Context) => Promise<void>): Promise<void> {
  const ctx = await boot(
    NAME, resolve(ROOT, 'cordis.yml'),
    loadOverlayPatches(NAME, resolve(ROOT, 'cordis.patch.yml')),
    undefined, new URL('..', import.meta.url).href,
  )
  try {
    await run(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

const userMsg = (text: string) =>
  createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

/** 路由走 agentOptions（与 src/index.ts 一致）；model id 决定脚本化适配器的剧本。 */
function makeAgent(ctx: Context, model: string) {
  serial += 1
  return ctx.agents.create({
    sessionId: SessionId(`d05-events-${RUN}-${serial}`),
    meta: { cwd: process.cwd() },
    agentOptions: { provider: 'lab-scripted', model },
  })
}

/** turn/end 的 reason.kind：用 session/event 订阅读，不碰同步读历史接口。 */
function trackTurnEnds(ctx: Context, agentId: string): string[] {
  const reasons: string[] = []
  ctx.on('session/event', (session, event) => {
    if (String(session.id) !== agentId || event.type !== 'turn/end') return
    reasons.push((event.data as { reason?: { kind?: string } }).reason?.kind ?? '?')
  })
  return reasons
}

test('agent/created · create 之前挂监听，收到 source=startup 与未中止的 signal', async () => {
  await withLoop(async (ctx) => {
    const seen: { agent: unknown; source: string; aborted: boolean | undefined }[] = []
    const off = ctx.on('agent/created', (payload) => {
      seen.push({ agent: payload.agent, source: payload.source, aborted: payload.signal?.aborted })
      return undefined
    })
    const handle = await makeAgent(ctx, 'created')
    off()
    try {
      assert.equal(seen.length, 1, 'create 一次应当 exact 一次 created')
      assert.equal(seen[0]?.agent, handle.agent, 'payload.agent 就是注册表里刚发布的那一个')
      assert.equal(seen[0]?.source, 'startup')
      // agents.create 经工厂传入初始化 signal（未取消），所以这里不是 undefined。
      assert.equal(seen[0]?.aborted, false)
    } finally {
      await handle.dispose()
    }
  })
})

test('agent/disposed · dispose 后一次，payload 指向被移除的那个 agent', async () => {
  await withLoop(async (ctx) => {
    const seen: unknown[] = []
    const off = ctx.on('agent/disposed', (payload) => { seen.push(payload.agent) })
    const handle = await makeAgent(ctx, 'disposed')
    assert.equal(seen.length, 0, 'dispose 之前不应有 disposed')
    await handle.dispose()
    off()
    assert.equal(seen.length, 1)
    assert.equal(seen[0], handle.agent)
  })
})

test('agent/pre-step · 每个 step 一次，payload 带 turn/step/messages 与 modelSelection', async () => {
  await withLoop(async (ctx) => {
    const handle = await makeAgent(ctx, 'pre-step')
    const seen: { turn: number; step: number; messages: number; route: string }[] = []
    let toolCalls = 0
    const offEvent = ctx.on('session/event', (session, event) => {
      if (String(session.id) === String(handle.agent.id) && event.type === 'tool/call') toolCalls += 1
    })
    const off = ctx.on('agent/pre-step', async (payload, next) => {
      seen.push({
        turn: payload.turn,
        step: payload.step,
        messages: payload.messages.length,
        route: `${payload.modelSelection.provider}/${payload.modelSelection.model}`,
      })
      return next()
    })
    handle.agent.followup(userMsg('跑一个完整 turn'))
    await handle.agent.whenIdle()
    off()
    offEvent()
    // 工具步从 inbox 认领 1 条用户消息；回答步没有新消息。
    assert.deepEqual(seen.map(item => [item.turn, item.step, item.messages]), [[1, 1, 1], [1, 2, 0]])
    assert.ok(seen.every(item => item.route === 'lab-scripted/pre-step'))
    assert.equal(toolCalls, 1, 'next() 交回默认决策：工具步真实执行')
    await handle.dispose()
  })
})

test('agent/request · 每 step 一次，next() 的配置冻结且原样返回（只观察不改写）', async () => {
  await withLoop(async (ctx) => {
    const handle = await makeAgent(ctx, 'request')
    const reasons = trackTurnEnds(ctx, String(handle.agent.id))
    const seen: { turn: number; step: number; route: string; frozen: boolean }[] = []
    const off = ctx.on('agent/request', async (payload, next) => { // check-deprecated:allow
      const config = await next()
      seen.push({
        turn: payload.turn,
        step: payload.step,
        route: `${config.provider}/${config.model}`,
        frozen: Object.isFrozen(config),
      })
      return config
    })
    handle.agent.followup(userMsg('跑一个完整 turn'))
    await handle.agent.whenIdle()
    off()
    assert.deepEqual(seen.map(item => [item.turn, item.step]), [[1, 1], [1, 2]])
    assert.ok(seen.every(item => item.route === 'lab-scripted/request'))
    assert.ok(seen.every(item => item.frozen), 'waterfall 交回的是冻结配置：只读不写')
    assert.deepEqual(reasons, ['completed'], '配置未被改写，turn 正常 completed')
    await handle.dispose()
  })
})

test('agent/request-error · fail 路由失败一次，failure/retryPolicy 可读，返回 undefined 不重试', async () => {
  await withLoop(async (ctx) => {
    const handle = await makeAgent(ctx, 'fail')
    const reasons = trackTurnEnds(ctx, String(handle.agent.id))
    let requests = 0
    const offRequest = ctx.on('agent/request', async (_payload, next) => { // check-deprecated:allow
      requests += 1
      return next()
    })
    const seen: {
      turn: number
      step: number
      provider: string
      code: string
      message: string
      retryPolicy: string
      action: string
      aborted: boolean
    }[] = []
    const offError = ctx.on('agent/request-error', async (payload, next) => {
      const action = await next()
      seen.push({
        turn: payload.turn,
        step: payload.step,
        provider: payload.provider,
        code: payload.failure.code,
        message: payload.failure.message,
        retryPolicy: payload.retryPolicy === undefined
          ? '未声明'
          : payload.retryPolicy.mode === 'normal'
            ? `normal/${payload.retryPolicy.maxRetries}`
            : 'always',
        action: action === undefined ? 'undefined' : action.kind,
        aborted: payload.signal.aborted,
      })
      return action
    })
    handle.agent.followup(userMsg('这个请求会失败'))
    await handle.agent.whenIdle()
    offError()
    offRequest()
    assert.equal(requests, 1, 'request-error 返回 undefined → 循环不重试：只发过一次请求')
    assert.equal(seen.length, 1)
    assert.deepEqual(seen.map(item => [item.turn, item.step]), [[1, 1]])
    assert.equal(seen[0]?.provider, 'lab-scripted')
    assert.equal(seen[0]?.code, 'RATE_LIMIT')
    assert.match(seen[0]?.message ?? '', /429/u)
    // 适配器不 override providerRetryPolicy → LlmRuntime 补默认 normal 策略（maxRetries=5）。
    assert.equal(seen[0]?.retryPolicy, 'normal/5')
    assert.equal(seen[0]?.action, 'undefined', 'next() 默认动作是 undefined：失败保持终局')
    assert.equal(seen[0]?.aborted, false, '失败不是取消：signal 未中止')
    assert.equal(handle.agent.status, 'idle')
    assert.deepEqual(reasons, ['error'])
    await handle.dispose()
  })
})
