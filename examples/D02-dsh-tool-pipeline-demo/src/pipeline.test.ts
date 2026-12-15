/**
 * pipeline.test.ts —— D02 新增四块缺口的硬验收：三个事件 + 呈现/排序。
 *
 * 每个用例自己 boot 一棵最小树（与 src/index.ts 同一份 cordis.patch.yml），
 * 断言只对着源码里可观察的承诺：
 *   - `tools/change` 没有 payload，注册/注销/可见性都会触发（core/tools/src/index.ts:106）；
 *   - `tools/execute` 是 waterfall，包住工具体，拿到可变的 ToolDispatchExecution；
 *   - `tools/result` 是 emit，拿到冻结的 exec 与冻结的最终结果（core/tools/src/pipeline.ts:415）；
 *   - `presentation.ts` 的 card 联合只用源码里真实存在的 DiffCallView / GenericCallView；
 *   - `toolOrder` 是 systemPrompt 的配置，装配期排序、未注册名字 fail-loud。
 *
 * @module dsh-lab/d02/pipeline.test
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt, TOOL_ORDER_REST } from '@deepseek-ai/dsh-system-prompt'
import { callTool } from './tools.ts'
import { traceTools } from './observers.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

/** 每个用例一棵干净的最小树；结束（含断言失败）时一定 dispose。 */
async function withPipeline(run: (ctx: Context) => Promise<void>): Promise<void> {
  const ctx = await boot(
    'dsh-tool-pipeline-demo', resolve(ROOT, 'cordis.yml'),
    loadOverlayPatches('dsh-tool-pipeline-demo', resolve(ROOT, 'cordis.patch.yml')),
    undefined, new URL('..', import.meta.url).href,
  )
  try {
    await run(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

/** patch 清单里声明过的行句柄（按 options.id 递归找，不用 resolve(id)）。 */
function rowOf(ctx: Context, id: string) {
  const entry = [...ctx.loader.entries()].find(row => row.options.id === id)
  if (entry === undefined) throw new Error(`cordis.patch.yml 里没有 id=${id} 的行`)
  return entry
}

async function setRow(ctx: Context, id: string, enabled: boolean): Promise<void> {
  await rowOf(ctx, id).update({ disabled: !enabled })
  await ctx.loader.await()
}

const visible = (ctx: Context) => ctx.tools.getAll().map(schema => schema.name)

/** tool-shelf 里 register 的先后（刻意非字典序）。 */
const SHELF_REGISTRATION = ['note_write', 'probe_zeta', 'note_read', 'probe_alpha']

// ── tools/change ────────────────────────────────────────────────────────────

test('tools/change · 注册与注销各触发一次，回调没有实参', async () => {
  await withPipeline(async (ctx) => {
    const trace = traceTools(ctx)
    await setRow(ctx, 'word-count', true)
    assert.equal(trace.changes.length, 1)
    assert.deepEqual(trace.changes[0]?.added, ['word_count'])
    assert.deepEqual(trace.changes[0]?.removed, [])
    // 0.3.0-rc.2 的 'tools/change'(): void —— 观察者一个实参都收不到。
    assert.equal(trace.changes[0]?.argc, 0)
    assert.deepEqual(trace.changes[0]?.visible, ['word_count'])

    await setRow(ctx, 'word-count', false)
    assert.equal(trace.changes.length, 2)
    assert.deepEqual(trace.changes[1]?.added, [])
    assert.deepEqual(trace.changes[1]?.removed, ['word_count'])
    assert.deepEqual(trace.changes[1]?.visible, [])
    trace.stop()
  })
})

test('tools/change · 注销顺序是注册顺序的逆序（effect 逆序回收）', async () => {
  await withPipeline(async (ctx) => {
    const trace = traceTools(ctx)
    await setRow(ctx, 'tool-shelf', true)
    // 一次 register 一条 effect → 四个工具四次 change，与插件里 register 的先后一致。
    assert.deepEqual(trace.changes.map(change => change.added[0]), SHELF_REGISTRATION)
    trace.changes.length = 0
    await setRow(ctx, 'tool-shelf', false)
    assert.deepEqual(trace.changes.map(change => change.removed[0]), [...SHELF_REGISTRATION].reverse())
    trace.stop()
  })
})

test('tools/change · restrict 只改 scoped 视图，全局集合不变但事件照发', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    const trace = traceTools(ctx)
    const handle = await ctx.agents.create({
      sessionId: SessionId(`pipeline-test-restrict-${Date.now().toString(36)}`),
      meta: { cwd: process.cwd() },
      setup: agentCtx => { agentCtx.tools.restrict({ allow: ['note_read'] }) },
    })
    try {
      assert.ok(trace.changes.length >= 1, 'restrict 应当触发 tools/change')
      // 全局视图没变：差值全空 —— 观察者只能看到「有变化」，看不到「谁变了」。
      assert.ok(trace.changes.every(change => change.added.length === 0 && change.removed.length === 0))
      assert.deepEqual(ctx.tools.getAll(handle.agent).map(schema => schema.name), ['note_read'])
      assert.deepEqual(visible(ctx), SHELF_REGISTRATION)
    } finally {
      await handle.dispose()
    }
    // agent 销毁（scoped 层回收）同样是一条可见性变化。
    assert.ok(trace.changes.length >= 2, 'agent 销毁也应触发 tools/change')
    trace.stop()
  })
})

// ── tools/execute ───────────────────────────────────────────────────────────

test('tools/execute · 入口拿到未冻结的 exec、已冻结的参数与 symbol 令牌', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'word-count', true)
    const trace = traceTools(ctx)
    const called = await callTool(ctx, 'word_count', { text: 'one two three' })
    assert.equal(called.isError, false)

    const dispatch = trace.dispatches[0]
    assert.ok(dispatch !== undefined, 'tools/execute 没有触发')
    assert.equal(dispatch.name, 'word_count')
    assert.deepEqual(dispatch.argumentKeys, ['text'])
    assert.deepEqual(dispatch.arguments, { text: 'one two three' })
    // 参数在进入策略层之前就过了一次 lossless 边界并冻结；exec 自身还没冻结。
    assert.equal(dispatch.argumentsFrozen, true)
    assert.equal(dispatch.frozenAtEntry, false)
    // 执行令牌是 symbol，不是可伪造的字符串；root 调用的 rootCallId 等于自己的 callId。
    assert.equal(dispatch.tokenType, 'symbol')
    assert.equal(dispatch.rootCallId, dispatch.callId)
    assert.equal(dispatch.signalAbortedAtEntry, false)
    // 这次调用没有 agent（ctx.tools.execute 未传 agent）→ 字段缺省。
    assert.equal(dispatch.hasAgent, false)
    trace.stop()
  })
})

test('tools/execute · next() 返回 post-execute 之前的派发结果', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'word-count', true)
    const trace = traceTools(ctx)
    const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
      if (exec.name !== 'word_count') return next()
      return { kind: 'accept', content: [...result.content, { type: 'text', text: '（测试追注）' }] }
    })
    const called = await callTool(ctx, 'word_count', { text: 'one two three' })
    offPost()

    const dispatch = trace.dispatches[0]
    const settled = trace.results[0]
    assert.ok(dispatch !== undefined && settled !== undefined)
    // execute 在 post-execute 之内层：它看到的还是 render 出来的原文。
    assert.equal(dispatch.dispatched.text, '3 词 / 13 字符')
    assert.equal(dispatch.dispatched.blocks, 1)
    // result 在 post-execute 之后：看到的是模型最终拿到的那一份。
    assert.equal(settled.text, '3 词 / 13 字符 （测试追注）')
    assert.equal(settled.text, called.content)
    // 顺序与配对：一次成功调用 = 一条 execute + 一条 result。
    assert.deepEqual(trace.order, ['execute', 'result'])
    trace.stop()
  })
})

// ── tools/result ────────────────────────────────────────────────────────────

test('tools/result · 结算后触发：exec 与 result 均已冻结，成功带 value', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'word-count', true)
    const trace = traceTools(ctx)
    await callTool(ctx, 'word_count', { text: 'one two three' })

    const settled = trace.results[0]
    assert.ok(settled !== undefined, 'tools/result 没有触发')
    assert.equal(settled.execFrozen, true)
    assert.equal(settled.resultFrozen, true)
    assert.equal(settled.isError, false)
    assert.equal(settled.hasValue, true)
    // 规范值（不是渲染文本）在同一份快照里：{words:3, chars:13}
    assert.deepEqual(settled.value, { words: 3, chars: 13 })
    assert.equal(settled.blocks, 1)
    assert.equal(settled.hasMeta, false)
    assert.equal(settled.errorMessage, undefined)
    assert.equal(settled.errorCode, undefined)
    trace.stop()
  })
})

test('tools/result · 被拒绝的调用没有 execute，但仍留下失败结果', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'word-count', true)
    const trace = traceTools(ctx)
    const removeGuard = ctx.tools.guard(() => '测试守卫：一律拒绝')
    const called = await callTool(ctx, 'word_count', { text: 'denied' })
    removeGuard()
    assert.equal(called.isError, true)

    // 没进 dispatch：pre-execute / guard 的拒绝在派发之前就定了。
    assert.equal(trace.dispatches.length, 0)
    const settled = trace.results[0]
    assert.ok(settled !== undefined, '失败调用也必须有 tools/result')
    assert.equal(settled.isError, true)
    assert.equal(settled.hasValue, false)
    assert.equal(settled.errorMessage, '测试守卫：一律拒绝')
    // guard 的拒绝理由只有文本，没有结构化 code。
    assert.equal(settled.errorCode, undefined)
    assert.equal(settled.text, 'Error: 测试守卫：一律拒绝')
    trace.stop()
  })
})

// ── presentation ────────────────────────────────────────────────────────────

test('presentation · note_write 声明 diff 卡片（调用态与完成态都是真实 DiffCallView/DiffResultView）', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    const target = resolve(HOME, 'notes/test-diff.txt')
    const definition = ctx.tools.get('note_write')
    assert.ok(definition !== undefined)

    const call = definition.presentCall?.({ path: target, text: 'hello' })
    assert.equal(call?.card, 'diff')
    if (call?.card !== 'diff') throw new Error('note_write 的调用态应当是 diff 卡片')
    assert.deepEqual(call.diffs, [{ path: target, oldText: null, newText: 'hello' }])
    assert.deepEqual(call.locations, [{ path: target }])
    assert.equal(call.title, `Write ${target}`)

    const written = await callTool(ctx, 'note_write', { path: target, text: 'hello' })
    assert.equal(written.isError, false)
    const done = definition.presentResult?.(
      { path: target, text: 'hello' },
      { content: [{ type: 'text', text: written.content }], isError: false },
    )
    // 完成态必须仍是 diff：否则 UI 会用原始结果文本盖掉 diff 卡片。
    assert.equal(done?.card, 'diff')
    if (done?.card !== 'diff') throw new Error('note_write 的完成态应当是 diff 卡片')
    assert.equal(done.title, `已写入 ${target}`)
  })
})

test('presentation · note_read 声明 generic 卡片 + kind=read + locations', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    const definition = ctx.tools.get('note_read')
    assert.ok(definition !== undefined)
    const call = definition.presentCall?.({ path: '/tmp/note.txt' })
    assert.equal(call?.card, 'generic')
    if (call?.card !== 'generic') throw new Error('note_read 的调用态应当是 generic 卡片')
    assert.equal(call.kind, 'read')
    assert.deepEqual(call.locations, [{ path: '/tmp/note.txt', line: 1 }])
    assert.deepEqual(call.rawInput, { path: '/tmp/note.txt' })
    // kind 只能是源码里 ToolCallKind 的取值。
    assert.ok(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other'].includes(String(call.kind)))
  })
})

test('presentation · 未声明呈现的工具回落到 undefined（UI 默认卡片）', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    const probe = ctx.tools.get('probe_alpha')
    assert.ok(probe !== undefined)
    assert.equal(probe.presentCall, undefined)
    assert.equal(probe.presentResult, undefined)
  })
})

test('presentation · presentResult 的标题随 isError 变化（纯函数、可重放）', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    const definition = ctx.tools.get('note_read')
    assert.ok(definition !== undefined)
    const args = { path: '/tmp/note.txt' }
    const ok = definition.presentResult?.(args, { content: [{ type: 'text', text: 'ok' }], isError: false })
    const failed = definition.presentResult?.(args, { content: [{ type: 'text', text: 'boom' }], isError: true })
    assert.equal(ok?.card, 'generic')
    assert.equal(failed?.card, 'generic')
    if (ok?.card !== 'generic' || failed?.card !== 'generic') throw new Error('note_read 的完成态应当是 generic 卡片')
    assert.equal(ok.title, '已读取 /tmp/note.txt')
    assert.equal(failed.title, '读取失败 /tmp/note.txt')
    // 纯函数：同一组入参调用两次结果深相等（实时渲染与回放共用同一条路径）。
    assert.deepEqual(definition.presentResult?.(args, { content: [{ type: 'text', text: 'ok' }], isError: false }), ok)
  })
})

// ── toolOrder ───────────────────────────────────────────────────────────────

test('toolOrder · 未配置时按字典序装配，且不等于注册顺序', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    assert.deepEqual(visible(ctx), SHELF_REGISTRATION)
    const order = (await ctx.systemPrompt.assemble()).tools.map(tool => tool.name)
    assert.deepEqual(order, ['note_read', 'note_write', 'probe_alpha', 'probe_zeta'])
    // 顺序来源是名字比较，不是插件里 register 的先后。
    assert.notDeepEqual(order, SHELF_REGISTRATION)
    assert.deepEqual(order, [...order].sort())
  })
})

test('toolOrder · 配置后按列出位置装配，<unlisted-tools> 收其余', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    await rowOf(ctx, 'system-prompt').update({
      config: { toolOrder: ['probe_zeta', TOOL_ORDER_REST, 'note_write'] },
    })
    await ctx.loader.await()
    const order = (await ctx.systemPrompt.assemble()).tools.map(tool => tool.name)
    // 列出在前 = probe_zeta；rest 处按字典序 = note_read, probe_alpha；列出在后 = note_write。
    assert.deepEqual(order, ['probe_zeta', 'note_read', 'probe_alpha', 'note_write'])
    // 配置重载会顺着 inject 链重放注册，集合原样回来。
    assert.deepEqual(visible(ctx), SHELF_REGISTRATION)
  })
})

test('toolOrder · 未注册的名字让装配失败（不是静默忽略）', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    await rowOf(ctx, 'system-prompt').update({
      config: { toolOrder: ['probe_zeta', TOOL_ORDER_REST, 'ghost'] },
    })
    await ctx.loader.await()
    await assert.rejects(ctx.systemPrompt.assemble(), (error: Error) => {
      assert.match(error.message, /toolOrder lists unregistered tool "ghost"/)
      // 报错把"已知工具"一并给出，便于定位拼写。
      assert.match(error.message, /known tools: note_read, note_write, probe_alpha, probe_zeta/)
      return true
    })
  })
})

test('toolOrder · 缺 <unlisted-tools> 在加载期就失败', () => {
  // personaPrefix/Suffix 是 Volatile<string>，由配置解析器注入；这里只验证 toolOrder 的加载期校验。
  const config = { toolOrder: ['probe_zeta'] } as unknown as ConstructorParameters<typeof SystemPrompt>[1]
  assert.throws(
    () => new SystemPrompt(new Context(), config),
    /must contain the "<unlisted-tools>" rest entry/,
  )
})

test('toolOrder · 改配置触发的重载会重放注册，注册集合原样恢复', async () => {
  await withPipeline(async (ctx) => {
    await setRow(ctx, 'tool-shelf', true)
    const before = visible(ctx)
    const row = rowOf(ctx, 'system-prompt')
    await row.update({ config: { toolOrder: ['note_write', TOOL_ORDER_REST] } })
    await ctx.loader.await()
    assert.deepEqual(visible(ctx), before)
    assert.deepEqual((await ctx.systemPrompt.assemble()).tools.map(tool => tool.name), ['note_write', 'note_read', 'probe_alpha', 'probe_zeta'])
    await row.update({ config: {} })
    await ctx.loader.await()
    assert.deepEqual(visible(ctx), before)
  })
})
