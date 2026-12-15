/**
 * dsh-tool-pipeline-demo —— 工具管线，全部离线、不经过模型：
 *   S1 注册与 effect 回收；
 *   S2 pre-execute 权限门（waterfall deny）；
 *   S3 post-execute 结果变换（waterfall accept）；
 *   S4 按 agent 收紧可见工具（scoped restrict 不外溢）；
 *   S5 单调守卫：只能拒绝，不能放行；
 *   S6 tools/change：注册、注销、可见性变化都触发（事件没有 payload）；
 *   S7 tools/execute 与 tools/result：一次调用的两个观察点；
 *   S8 presentation：工具自己声明呈现方式（diff / generic / 默认回落）；
 *   S9 toolOrder：顺序由配置决定，与注册顺序无关。
 * word-count 与 tool-shelf 两个插件在 cordis.patch.yml 里声明（初始禁用），
 * 九个场景全部通过行句柄的 disabled / config 开关驱动，不编程式挂插件。
 * Node 与 Bun 双运行时：不挂 ptc/subprocess，无需任何 Bun 补丁。
 *
 * 出题意图：把「模型能调用工具」拆成 注册 → 可见性 → pre-execute → execute → post-execute → result
 *   五段管线，让学习者亲眼看到权限为什么不写死在工具实现里——每个控制面都能单独干预同一次调用。
 *   九个场景各打中一个控制面，只做行开关，不编程式挂插件。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K1] 注册是 effect ｜ [K2] pre-execute 是 waterfall ｜ [K3] post-execute 改模型可见内容 ｜
 *   [K4] restrict 单向收紧 ｜ [K5] guard 单调 ｜ [K7] execute/result 两个观察点 ｜
 *   [K8] presentation 纯投影 ｜ [K9] toolOrder 是装配配置 ｜ [K11] 自写插件也走声明式
 */
import { mkdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TOOL_ORDER_REST } from '@deepseek-ai/dsh-system-prompt'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import { blocksToText, callTool, preview } from './tools.ts'
import { traceTools } from './observers.ts'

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
  'dsh-tool-pipeline-demo', CONFIG,
  loadOverlayPatches('dsh-tool-pipeline-demo', PATCH),
  undefined, BASE_URL,
)

function assert(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(`断言失败：${message}`)
}

/** 把示例根目录换成 `<demo>/`：输出与机器路径无关。 */
function stable(text: string): string {
  return text.split(ROOT).join('<demo>/')
}

// [K11] 自写插件也走声明式：patch 清单里声明的行，按 options.id 找行句柄，
// 场景只做开关，挂载与回收都交给 loader——代码里没有一处 ctx.plugin()。
// 注意：ctx.loader.resolve(id) 只查根树，patch 行挂在 include 子树里会找不到，
// 所以这里递归遍历 entries() 按 options.id 匹配。
function rowOf(ctx: Context, id: string) {
  const entry = [...ctx.loader.entries()].find(row => row.options.id === id)
  if (!entry) throw new Error(`cordis.patch.yml 里没有 id=${id} 的行`)
  return entry
}

async function setRow(ctx: Context, id: string, enabled: boolean): Promise<void> {
  await rowOf(ctx, id).update({ disabled: !enabled })
  await ctx.loader.await()
}

// ── S1：注册与回收 ─────────────────────────────────────────────────────────
// [K1] 注册是 effect：ctx.tools.register() 挂进调用方 fiber 的 effect 链，
// 销毁 fiber（这里表现为把行 disabled）工具就自动反注册——热重载不需要任何「反注册」代码。
console.log('\n=== S1 注册工具与 effect 回收 ===')
const before = ctx.tools.getAll().map(schema => schema.name)
console.log(`启用前工具数：${before.length}（word-count 行初始禁用）`)
//
await setRow(ctx, 'word-count', true)
const after = ctx.tools.getAll().map(schema => schema.name)
assert(after.includes('word_count'), 'word_count 未出现在可见工具里')
console.log(`启用后新增：${after.filter(n => !before.includes(n)).join(', ')}`)
const first = await callTool(ctx, 'word_count', { text: 'DeepSeek Harness 里每一次工具调用都是可观察的' })
assert(!first.isError, `工具调用失败：${first.content}`)
console.log(`调用结果：${first.content}`)
//
await setRow(ctx, 'word-count', false)
const recycled = ctx.tools.getAll().map(schema => schema.name)
assert(!recycled.includes('word_count'), '禁用之后工具仍在')
console.log(`禁用后工具集合已回收（${recycled.length} 个）`)

// ── S2：pre-execute 拒绝 ───────────────────────────────────────────────────
// [K2] pre-execute 是 waterfall：监听要么给出决定（allow / deny / ask / cancel），
// 要么 next() 交给下一个；返回决定即「认领」，后面的监听不再运行。
console.log('\n=== S2 pre-execute 权限门 ===')
await setRow(ctx, 'word-count', true)
// 注意：监听器挂在根 ctx 上，不随插件 fiber 销毁——必须拿 off 句柄手动解除，
// 否则 S2 的 deny 会泄漏到后续场景。
const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
  if (exec.name === 'word_count') {
    console.log(`pre-execute 拦截 ${exec.name}`)
    return { kind: 'deny', reason: '本场景规定：word_count 一律拒绝' }
  }
  return next()
})
const denied = await callTool(ctx, 'word_count', { text: 'should be denied' })
assert(denied.isError, 'deny 之后调用不应成功')
console.log(`模型看到的拒绝原因：${denied.content}`)
offPre()
await setRow(ctx, 'word-count', false)

// ── S3：post-execute 追加说明 ──────────────────────────────────────────────
// [K3] post-execute 改的是「模型可见内容」：accept.content 整段替换，
// 规范值（result.value）不变——「模型看摘要、日志存全文」就实现在这里。
console.log('\n=== S3 post-execute 结果变换 ===')
await setRow(ctx, 'word-count', true)
const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
  if (exec.name !== 'word_count') return next()
  // accept 的 content 字段整段替换模型可见内容。
  return {
    kind: 'accept',
    content: [...result.content, { type: 'text', text: '（本次结果由 post-execute 监听补充说明）' }],
  }
})
const appended = await callTool(ctx, 'word_count', { text: 'one two three' })
assert(appended.content.includes('post-execute'), 'post-execute 的补充没有出现在结果里')
console.log(`返回内容：${appended.content}`)
offPost()
await setRow(ctx, 'word-count', false)

// ── S4：按 agent 收紧可见工具 ──────────────────────────────────────────────
// [K4] restrict 单向收紧、必须 scoped：只能在 agent.ctx 上调用（全局调用直接抛错），
// 只影响该 agent 的下一次装配，全局注册表不动；作用域只能减少工具、不能凭空增加。
console.log('\n=== S4 按 agent 收紧可见工具 ===')
await setRow(ctx, 'word-count', true)
const all = ctx.tools.getAll().map(schema => schema.name)
console.log(`全局可见工具数：${all.length}`)
const handle = await ctx.agents.create({
  sessionId: SessionId(`pipeline-restrict-${Date.now().toString(36)}`),
  meta: { cwd: process.cwd() },
  setup: agentCtx => {
    // scoped 收紧只影响这个 agent 的下一轮装配。
    agentCtx.tools.restrict({ allow: ['word_count'] })
  },
})
const scoped = ctx.tools.getAll(handle.agent).map(schema => schema.name)
console.log(`该 agent 可见：${scoped.join(', ')}（${scoped.length} 个）`)
assert(scoped.length === 1 && scoped[0] === 'word_count', '收紧后的工具集合不符预期')
const stillAll = ctx.tools.getAll().map(schema => schema.name)
assert(stillAll.length === all.length, '全局工具集合被 scoped 收紧影响了')
console.log(`全局仍为 ${stillAll.length} 个（scoped 收紧不外溢）`)
await handle.dispose()
await setRow(ctx, 'word-count', false)

// ── S5：单调守卫 ───────────────────────────────────────────────────────────
// [K5] guard 单调：它在所有 pre-execute 监听之后运行，且没有 allow 返回值——
// 只能返回拒绝理由或 undefined。所以无论前面的监听怎么放行，守卫都能兜住。
console.log('\n=== S5 单调守卫：只能拒绝，不能放行 ===')
await setRow(ctx, 'word-count', true)
// 先让 pre-execute 放行，再由 guard 拒绝：证明 guard 不能被 allow 覆盖。
const offAllow = ctx.on('tools/pre-execute', async (_exec, next) => next())
const removeGuard = ctx.tools.guard(exec =>
  exec.name === 'word_count' ? '守卫禁止：word_count 在本场景不可用' : undefined,
)
const blocked = await callTool(ctx, 'word_count', { text: 'blocked by guard' })
assert(blocked.isError, 'guard 拒绝之后调用不应成功')
console.log(`guard 的拒绝原因：${preview(blocksToText(blocked.content))}`)
removeGuard()
const allowed = await callTool(ctx, 'word_count', { text: 'allowed again' })
assert(!allowed.isError, '移除 guard 后应当恢复')
console.log(`移除 guard 后恢复：${allowed.content}`)
offAllow()
await setRow(ctx, 'word-count', false)

// ── S6：tools/change —— 注册 / 注销 / 可见性 ───────────────────────────────
// [K6] tools/change 没有 payload：回调实参个数恒为 0，只知道「有变化」。
// 「新增/消失了什么」只能由观察者自己对比注册表快照——见 observers.ts 的 [K6]。
console.log('\n=== S6 tools/change：注册、注销、可见性都触发 ===')
const trace = traceTools(ctx)
await setRow(ctx, 'tool-shelf', true)
const registrations = [...new Set(trace.changes.flatMap(change => change.added))]
assert(registrations.length === 4, `启用 tool-shelf 只观察到 ${registrations.length} 个新增`)
assert(trace.changes.every(change => change.argc === 0), 'tools/change 在 0.3.0-rc.2 没有实参')
console.log(`启用 tool-shelf → ${trace.changes.length} 次 change，每次新增一个：${registrations.join(', ')}`)
console.log(`回调实参个数：${trace.changes[0]?.argc}（0.3.0-rc.2 的 tools/change 没有 payload，差值要观察者自己 diff）`)
trace.changes.length = 0
await setRow(ctx, 'tool-shelf', false)
const unregistered = [...new Set(trace.changes.flatMap(change => change.removed))]
assert(unregistered.length === 4, `禁用 tool-shelf 只观察到 ${unregistered.length} 个消失`)
assert(trace.changes.every(change => change.added.length === 0), '注销不应报告新增')
console.log(`禁用 tool-shelf → ${trace.changes.length} 次 change，逐个消失：${unregistered.join(', ')}`)
await setRow(ctx, 'tool-shelf', true)
trace.changes.length = 0
// 可见性变化：restrict 只改该 agent 的视图，全局集合不动，但 tools/change 照样触发。
const visibility = await ctx.agents.create({
  sessionId: SessionId(`pipeline-visibility-${Date.now().toString(36)}`),
  meta: { cwd: process.cwd() },
  setup: agentCtx => { agentCtx.tools.restrict({ allow: ['note_read'] }) },
})
assert(trace.changes.length >= 1, 'restrict 没有触发 tools/change')
assert(trace.changes.every(change => change.added.length === 0 && change.removed.length === 0),
  'restrict 不该改变全局可见集合')
console.log(`agent 收紧可见性 → ${trace.changes.length} 次 change，全局差值全空（scoped 变化看不见）`)
console.log(`该 agent 可见：${ctx.tools.getAll(visibility.agent).map(schema => schema.name).join(', ')}`)
await visibility.dispose()
trace.stop()

// ── S7：tools/execute 与 tools/result ─────────────────────────────────────
// [K7] 一次调用的两个观察点：tools/execute 是 waterfall，包住工具体、在 post-execute 之内层；
// tools/result 是 emit，在 post-execute 与最终物化之后触发，拿到的是冻结快照。
// 被拒绝的调用不进 tools/execute，但一定有 tools/result——失败也要留下可观察的最终结果。
console.log('\n=== S7 tools/execute 与 tools/result：同一次调用的两个观察点 ===')
await setRow(ctx, 'word-count', true)
const trace2 = traceTools(ctx)
// post-execute 只改模型可见内容：execute 观察点在它之前，result 观察点在它之后。
const offPost7 = ctx.on('tools/post-execute', async (exec, result, next) => {
  if (exec.name !== 'word_count') return next()
  return { kind: 'accept', content: [...result.content, { type: 'text', text: '（S7 在 post-execute 追注）' }] }
})
const observed = await callTool(ctx, 'word_count', { text: 'one two three' })
offPost7()
const dispatch = trace2.dispatches.at(-1)
const settled = trace2.results.at(-1)
assert(dispatch !== undefined && settled !== undefined, 'tools/execute / tools/result 没有都触发')
assert(trace2.order.join('>') === 'execute>result', `事件顺序不符：${trace2.order.join('>')}`)
assert(dispatch.frozenAtEntry === false && settled.execFrozen, 'exec 应在 tools/result 之前才冻结')
console.log(`tools/execute：name=${dispatch.name} token=${dispatch.tokenType} 参数键=[${dispatch.argumentKeys.join(', ')}] 参数已冻结=${dispatch.argumentsFrozen} 入口 exec 已冻结=${dispatch.frozenAtEntry}`)
console.log(`  next() 之后（post-execute 之前）看到：${dispatch.dispatched.text}`)
console.log(`tools/result：exec 已冻结=${settled.execFrozen} result 已冻结=${settled.resultFrozen} isError=${settled.isError} value=${JSON.stringify(settled.value)}`)
console.log(`  post-execute 之后看到：${settled.text}（比上一行多出追注）`)
assert(dispatch.dispatched.text !== settled.text, '两个观察点看到的内容应当不同')
assert(settled.text === observed.content, 'tools/result 看到的必须是模型最终看到的那份')
// 被拒绝的调用不进 tools/execute，但仍有 tools/result：失败也要留下可观察的最终结果。
const dispatchesBefore = trace2.dispatches.length
const resultsBefore = trace2.results.length
const removeGuard7 = ctx.tools.guard(() => '本场景规定：word_count 一律拒绝')
const refused = await callTool(ctx, 'word_count', { text: 'denied' })
removeGuard7()
const refusedResult = trace2.results.at(-1)
assert(refused.isError && refusedResult !== undefined && refusedResult.isError, 'guard 拒绝没有产生失败结果')
assert(trace2.dispatches.length === dispatchesBefore, '被拒绝的调用不应进入 tools/execute')
console.log(`被 guard 拒绝的调用：tools/execute 增量 ${trace2.dispatches.length - dispatchesBefore} 次，tools/result 增量 ${trace2.results.length - resultsBefore} 次（isError=${refusedResult.isError}，error.code=${String(refusedResult.errorCode)}）`)
trace2.stop()
await setRow(ctx, 'word-count', false)

// ── S8：presentation —— 工具自己声明怎么呈现 ───────────────────────────────
// [K8] presentation 是纯投影：presentCall / presentResult 只依赖参数与结果，
// 只影响显示、不影响模型可见内容；不声明就回落默认卡片，实时与回放走同一条路。
console.log('\n=== S8 presentation：diff / generic / 默认回落 ===')
await setRow(ctx, 'tool-shelf', true)
const notePath = resolve(HOME, 'notes/presentation.txt')
const written = await callTool(ctx, 'note_write', { path: notePath, text: 'presentation 是纯函数' })
assert(!written.isError, `note_write 失败：${written.content}`)
const writeDef = ctx.tools.get('note_write')
const readDef = ctx.tools.get('note_read')
const probeDef = ctx.tools.get('probe_alpha')
assert(writeDef !== undefined && readDef !== undefined && probeDef !== undefined, 'tool-shelf 的工具没注册上')
const writeArgs = { path: notePath, text: 'presentation 是纯函数' }
// presentCall / presentResult 是纯函数：只依赖参数与结果，实时与回放都走同一条路。
const writeCall = writeDef.presentCall?.(writeArgs)
const writeDone = writeDef.presentResult?.(writeArgs, { content: [{ type: 'text', text: written.content }], isError: false })
const readCall = readDef.presentCall?.({ path: notePath })
const probeCall = probeDef.presentCall?.({ label: 'alpha' })
assert(writeCall?.card === 'diff' && writeDone?.card === 'diff', 'note_write 应声明 diff 卡片')
assert(readCall?.card === 'generic' && readCall.kind === 'read', 'note_read 应声明 generic 卡片 + kind=read')
assert(probeCall === undefined, 'probe_alpha 没声明呈现，应回落到默认卡片')
/** 一张调用态卡片的一行摘要（UI 桥接层做的事，这里只打印关键字段）。 */
function showCall(view: ToolCallView | undefined): string {
  if (view === undefined) return 'undefined（未声明 → UI 用默认卡片）'
  switch (view.card) {
    case 'generic':
      return `card=generic title=${stable(view.title)} kind=${view.kind ?? 'other'} locations=${view.locations?.length ?? 0}`
    case 'diff':
      return `card=diff title=${stable(view.title)} diffs=${view.diffs.length} locations=${view.locations?.length ?? 0}`
    case 'terminal':
      return `card=terminal title=${stable(view.title)} cwd=${view.cwd ?? '-'}`
  }
}

/** 一张完成态卡片的一行摘要。 */
function showResult(view: ToolResultView | undefined): string {
  if (view === undefined) return 'undefined（未声明 → UI 保留调用态标题、渲染原始结果）'
  switch (view.card) {
    case 'generic':
      return `card=generic title=${stable(view.title ?? '')} content=${view.content?.length ?? 0}`
    case 'diff':
      return `card=diff title=${stable(view.title ?? '')} diffs=${view.diffs.length}`
    case 'terminal':
      return `card=terminal title=${stable(view.title ?? '')} exitCode=${view.exitCode ?? '-'}`
    case 'search':
      return `card=search shape=${view.shape} total=${view.total} truncated=${view.truncated}`
    case 'read':
      return `card=read path=${view.path} lines=${view.lines.length} total=${view.totalLines}`
    case 'web':
      return `card=web kind=${view.kind}`
  }
}
console.log(`note_write.presentCall   → ${showCall(writeCall)}`)
console.log(`note_write.presentResult → ${showResult(writeDone)}`)
console.log(`note_read.presentCall     → ${showCall(readCall)}`)
console.log(`probe_alpha.presentCall   → ${showCall(probeCall)}`)
const writtenValue = written.value as { path: string; chars: number }
console.log(`写出的文件：${relative(ROOT, notePath)}（${writtenValue.chars} 字符）`)

// ── S9：toolOrder —— 顺序由配置决定，与注册顺序无关 ────────────────────────
// [K9] toolOrder 是 systemPrompt 的装配配置，不是 tools 包的：未配置 = 字典序，
// 配置后 = 列出项按位置 + <unlisted-tools>（TOOL_ORDER_REST，必须出现且只出现一次），
// 写了未注册的名字直接 fail-loud；改配置会重载依赖链，注册集合原样回来。
console.log('\n=== S9 toolOrder：顺序由配置决定，不等于注册顺序 ===')
const registrationOrder = ctx.tools.getAll().map(schema => schema.name)
console.log(`注册顺序（tool-shelf 里 register 的先后）：note_write → probe_zeta → note_read → probe_alpha`)
const defaultOrder = (await ctx.systemPrompt.assemble()).tools.map(tool => tool.name)
assert(JSON.stringify(defaultOrder) !== JSON.stringify(registrationOrder), '默认顺序不该等于注册顺序')
assert(JSON.stringify(defaultOrder) === JSON.stringify([...defaultOrder].sort()), '未配置 toolOrder 时应是字典序')
console.log(`未配置 toolOrder → ${defaultOrder.join(' → ')}（字典序）`)
const systemPromptRow = rowOf(ctx, 'system-prompt')
await systemPromptRow.update({ config: { toolOrder: ['probe_zeta', TOOL_ORDER_REST, 'note_write'] } })
await ctx.loader.await()
// 改 systemPrompt 配置会重载 tools → tool-shelf（inject 链），注册集合原样回来。
assert(JSON.stringify(ctx.tools.getAll().map(schema => schema.name)) === JSON.stringify(registrationOrder),
  '配置重载后 tool-shelf 的注册集合应原样恢复')
const configuredOrder = (await ctx.systemPrompt.assemble()).tools.map(tool => tool.name)
assert(JSON.stringify(configuredOrder) === JSON.stringify(['probe_zeta', 'note_read', 'probe_alpha', 'note_write']),
  `配置的 toolOrder 没有生效：${configuredOrder.join(', ')}`)
console.log(`toolOrder = [probe_zeta, ${TOOL_ORDER_REST}, note_write] → ${configuredOrder.join(' → ')}`)
// 写了未注册的名字：装配直接失败，不是静默忽略。
await systemPromptRow.update({ config: { toolOrder: ['probe_zeta', TOOL_ORDER_REST, 'ghost'] } })
await ctx.loader.await()
const rejected = await ctx.systemPrompt.assemble().then(() => undefined, (error: unknown) => error)
assert(rejected instanceof Error && rejected.message.includes('toolOrder lists unregistered tool'), '未注册的 toolOrder 名字没有让装配失败')
console.log(`toolOrder 写了未注册的 ghost → 装配失败：${preview(rejected.message)}`)
await systemPromptRow.update({ config: {} })
await ctx.loader.await()
const restoredOrder = (await ctx.systemPrompt.assemble()).tools.map(tool => tool.name)
assert(JSON.stringify(restoredOrder) === JSON.stringify(defaultOrder), '复位后应回到字典序')
console.log(`复位 toolOrder → ${restoredOrder.join(' → ')}（回到字典序）`)
await setRow(ctx, 'tool-shelf', false)

await ctx.fiber.dispose()
console.log('\nTOOL_PIPELINE_OK')