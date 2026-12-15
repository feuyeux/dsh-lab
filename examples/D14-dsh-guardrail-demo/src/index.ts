/**
 * dsh-guardrail-demo —— 自写安全护栏插件的完整策略面 + guard 组的另外两个策略，全部离线：
 *   S1 观察与脱敏：allow 的调用打印一行脱敏预览，日志先于工具函数体；
 *   S2 deny：工具名单与危险命令模式，先留痕再拦截，函数体绝不执行；
 *   S3 ask：管线自动走 approval 缝——批准/拒绝/无回答器/无 agent 四条路；
 *   S4 cancel：规范取消结果，不呈现策略拒绝；
 *   S5 guard 对照：官方单调守卫在 pre-execute 之后求值，只能拒绝不能放行；
 *   S6 timeout-policy：工具自己声明的 timeoutMs 先到 → 结果被换成 TOOL_TIMEOUT；
 *   S7 repeat-tool-reminder：同一调用第 3 次起注入提醒（第 5 次给细节版），换工具即重置。
 * 关键认识：四条决定在 pre-execute；超时在 tools/execute 包一层；重复提醒只在
 * post-execute 往决策里加 additionalContexts——三条缝、三种形状，别混用。
 * Node 与 Bun 双运行时：不挂 ptc/subprocess，无需任何 Bun 补丁。
 *
 * 出题意图：把「给工具调用加一道安全门」拆成四条缝、三种决定形状——pre-execute 的
 *   allow/deny/ask/cancel、guard 的单调拒绝、execute 的超时替换、post-execute 的
 *   重复提醒；让学习者看清「超时不是 deny、提醒不是结果替换」，并学会用探针与
 *   脚本化适配器把证据链完全离线地造出来。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K1] 决定形状与优先级链 ｜ [K2] 非 allow 先留痕 ｜ [K3] 脱敏落在键名上
 *   [K4] ask 走审批缝 ｜ [K5] 审批必须在 open turn 内 ｜ [K6] cancel 是规范取消
 *   [K7] guard 是单调兜底 ｜ [K8] timeout 替换结果 ｜ [K9] 预算是执行侧元数据
 *   [K10] 调用方先取消 ≠ 插件超时 ｜ [K11] 提醒只加不改 ｜ [K12] 重复链按规范化参数记账
 *   [K13] 证据链完全离线 ｜ [K14] 装配全在 patch 清单
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-approval'
import { blocksToText, executeTool } from './tools.ts'
import { BUDGET_BODY_MS, bodyOrder, bodySawGuardrail, budgetEvidence, guardrailLines } from './seam.ts'
import { REPEAT_CANONICAL_ARGUMENTS, REPEAT_MODEL, SWITCH_MODEL } from './seam.ts'
import { runScriptedTurn } from './session-probe.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')

const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

// 护栏日志收集器：包装 stdout.write，护栏行（sink: stdout）进数组后照常透传。
// 工具函数体靠这个数组证明「日志先于我」；被拦截的调用靠它证明「谁拦的我」。
// [K13] 证据链完全离线：stdout 包装器把护栏行收进数组，探针工具在函数体第一行
// 查现场，脚本化适配器让「必须有模型步」的策略也能不花 key 跑起来——
// 三件套都不需要 key、不需要网络。
const originalWrite = process.stdout.write.bind(process.stdout)
process.stdout.write = ((chunk: Uint8Array | string, ...rest: unknown[]) => {
  const text = String(chunk)
  if (text.includes('[safety-guardrail]')) guardrailLines.push(text.trimEnd())
  return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
}) as typeof process.stdout.write

// [K14] 装配全在 patch 清单：15 行里 3 行是自写文件（护栏、探针工具、脚本化
// 适配器），其余是官方包——boot 后全程在位，代码里没有一处 ctx.plugin()。
const ctx = await boot(
  'dsh-guardrail-demo', CONFIG,
  loadOverlayPatches('dsh-guardrail-demo', PATCH),
  undefined, BASE_URL,
)

function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}

/** 取失败结果的结构化错误码（ApprovalError / AbortError 等）。 */
function errorCode(result: { isError?: boolean; error?: { info?: { code?: string } } }): string | undefined {
  return result.isError === true ? result.error?.info?.code : undefined
}

// ── S1：观察与脱敏——日志先于工具函数体 ────────────────────────────────────
console.log('\n=== S1 观察与脱敏 ===')
{
  const result = await executeTool(ctx, 'demo_echo', {
    text: 'hello guardrail',
    apiKey: 'sk-live-123',
    authorization: 'Bearer abc',
    maxTokens: 4096,
  })
  console.log(`echo 结果：${blocksToText(result.content)}`)
  assert(result.isError !== true, 'allow 的调用应当执行')

  const line = guardrailLines.find(l => l.includes('tool=demo_echo')) ?? ''
  console.log(`日志先于函数体：${bodySawGuardrail['demo_echo'] === true}`)
  assert(bodySawGuardrail['demo_echo'] === true, '护栏日志必须先于工具函数体')
  // [K3] 脱敏落在键名上：键名规范化后精确或后缀匹配，apiKey / authorization
  // 命中，而 maxTokens 不被 token 误伤——否则模型配置里的预算字段也会被涂掉。
  const redacted = line.includes('[REDACTED]')
  const noLeak = !line.includes('sk-live-123') && !line.includes('Bearer abc')
  const budgetIntact = line.includes('"maxTokens":4096')
  console.log(`脱敏：[REDACTED] 在场=${redacted}，明文密钥缺席=${noLeak}，maxTokens 未误伤=${budgetIntact}`)
  assert(redacted && noLeak && budgetIntact, '脱敏预览不符')
}

// ── S2：deny——名单与命令模式，先留痕再拦截 ────────────────────────────────
console.log('\n=== S2 deny：名单与命令模式 ===')
{
  const byList = await executeTool(ctx, 'demo_danger', {})
  // [K2] 非 allow 先留痕再返回：留痕是「谁在什么时候被哪条规则拦下」的唯一证据，
  // 所以 deny/ask/cancel 都要先把这一行写出去，再把决定返回给管线。
  const listLine = guardrailLines.find(l => l.includes('deny tool=demo_danger')) ?? ''
  console.log(`名单 deny：isError=${byList.isError === true}，留痕=${listLine.includes('reason=')}`)
  assert(byList.isError === true && listLine.includes('deny list'), '名单拒绝应当留痕并拦截')

  // 模式 deny 用不在名单上的 demo_shell：优先级 cancel > 名单 > 模式，
  // 名单工具永远先被名单拦下，模式规则要用干净工具才能单独看见。
  // [K1] 决定形状与优先级链：cancel > deny（名单）> deny（命令模式）> ask > allow。
  // 优先级有掩盖效应——同一个工具既在名单又命中模式时，reason 永远是名单那条。
  const byPattern = await executeTool(ctx, 'demo_shell', { command: 'rm -rf /tmp/x' })
  console.log(`模式 deny：isError=${byPattern.isError === true}，reason=${blocksToText(byPattern.content)}`)
  assert(byPattern.isError === true && blocksToText(byPattern.content).includes('forbidden pattern'), '命令模式应当拒绝')
  console.log(`函数体从未执行：${!bodyOrder.includes('demo_danger') && !bodyOrder.includes('demo_shell')}`)
  assert(!bodyOrder.includes('demo_danger') && !bodyOrder.includes('demo_shell'), '被拒绝的工具函数体不应执行')
}

// ── S3：ask——管线自动走 approval 缝 ───────────────────────────────────────
console.log('\n=== S3 ask：审批缝 ===')
const askHandle = await ctx.agents.create({
  sessionId: SessionId('guardrail-demo-ask'),
  meta: { cwd: process.cwd() },
})
{
  const agent = askHandle.agent
  // approval.request() 必须在 open turn 内：审计对（approval/asked + decided）
  // 要被 turn 包住，否则重载时是崩溃尾巴垃圾。真实部署里 turn 由 agent-loop
  // 打开；这里直接驱动管线，所以手动 append turn/start 把门打开。
  // [K5] 审批必须在 open turn 内：turn 外直接抛错，因为审计对必须被 turn 包住，
  // 否则崩溃重载会留下不完整的垃圾记录。
  agent.session.append('turn/start', { turn: 1 })

  // 回答器批准：ask → allowed-once → 照常执行。
  // [K4] ask 走审批缝：护栏只返回 { kind: 'ask', reason }，不自己调审批——
  // 管线把它映射成 approval.request()（带真实 callId），四种结局各有错误码。
  const offAllow = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'allowed-once')
  const allowed = await executeTool(ctx, 'demo_ask', {}, agent)
  offAllow()
  console.log(`回答器批准：isError=${allowed.isError === true}（allowed-once → 执行）`)
  assert(allowed.isError !== true && bodyOrder.includes('demo_ask'), '批准后应当执行')

  // 回答器拒绝：deny 带 ApprovalError/APPROVAL_REJECTED。
  const offReject = ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'rejected')
  const rejected = await executeTool(ctx, 'demo_ask', {}, agent)
  offReject()
  console.log(`回答器拒绝：code=${errorCode(rejected)}`)
  assert(errorCode(rejected) === 'APPROVAL_REJECTED', '拒绝应当带 APPROVAL_REJECTED')

  // 无回答器：fail-closed（unavailable），不是默许。
  const unanswered = await executeTool(ctx, 'demo_ask', {}, agent)
  console.log(`无回答器：code=${errorCode(unanswered)}`)
  assert(errorCode(unanswered) === 'APPROVAL_UNAVAILABLE', '无回答器应当 fail-closed')

  // 无 agent：审批请求没有路由对象，同样降级 unavailable。
  const standalone = await executeTool(ctx, 'demo_ask', {})
  console.log(`无 agent：code=${errorCode(standalone)}`)
  assert(errorCode(standalone) === 'APPROVAL_UNAVAILABLE', '无 agent 应当降级 unavailable')
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

// ── S4：cancel——规范取消结果 ──────────────────────────────────────────────
console.log('\n=== S4 cancel：规范取消 ===')
{
  // [K6] cancel 是规范取消：走 ABORTED_BEFORE_DISPATCH 这条规范取消结果，
  // 不呈现任何策略身份——deny 给理由（模型能据此改道），cancel 不给。
  const cancelled = await executeTool(ctx, 'demo_cancel', {})
  console.log(`cancel 结果：${blocksToText(cancelled.content)}`)
  assert(cancelled.isError === true && errorCode(cancelled) === 'ABORTED_BEFORE_DISPATCH', 'cancel 应当走规范取消结果')
  console.log(`函数体未执行：${!bodyOrder.includes('demo_cancel')}`)
  assert(!bodyOrder.includes('demo_cancel'), '被取消的工具函数体不应执行')
}

// ── S5：guard 对照——单调拒绝，pre-execute 之后求值 ────────────────────────
console.log('\n=== S5 guard 对照：单调拒绝 ===')
{
  // 护栏对 demo_guarded 是 allow（日志照打），但官方 guard 在其后仍然拒绝。
  // [K7] guard 是单调兜底：它在所有 pre-execute 监听之后才求值，且没有 allow
  // 结果——监听顺序不能把拒绝翻回放行，摘除即恢复。
  const release = ctx.tools.guard(exec => (exec.name === 'demo_guarded' ? 'monotonic guard denial' : undefined))
  const guarded = await executeTool(ctx, 'demo_guarded', {})
  const allowLine = guardrailLines.filter(l => l.includes('pre-execute tool=demo_guarded')).length
  console.log(`guard 在场：isError=${guarded.isError === true}（pre-execute 仍 allow，日志 × ${allowLine}）`)
  assert(guarded.isError === true && blocksToText(guarded.content).includes('monotonic guard denial'), 'guard 应当单调拒绝')

  // 摘掉 guard 后同一调用放行——guard 没有 allow 结果，摘除即恢复。
  release()
  const freed = await executeTool(ctx, 'demo_guarded', {})
  console.log(`guard 摘除：isError=${freed.isError === true}`)
  assert(freed.isError !== true, '摘除 guard 后应当放行')
}

// ── S6：timeout-policy——预算先到，结果被换成 TOOL_TIMEOUT ──────────────────
console.log('\n=== S6 timeout-policy：预算超时 ===')
{
  // 两个预算探针的函数体时长完全相同（BUDGET_BODY_MS），唯一变量是声明的 timeoutMs。
  const overBudgetMs = ctx.tools.get('demo_budget_over')?.timeoutMs
  const underBudgetMs = ctx.tools.get('demo_budget_under')?.timeoutMs

  const over = await executeTool(ctx, 'demo_budget_over', {})
  // [K8] timeout-policy 在 tools/execute 上替换结果：函数体照常跑过（协作取消），
  // 但模型看到的是被换成的 TOOL_TIMEOUT——「函数体跑没跑」与「模型看到什么」
  // 是两回事，超时不是 deny。
  const overEvidence = budgetEvidence['demo_budget_over']
  console.log(`超预算：budget=${overBudgetMs}ms，body 目标=${BUDGET_BODY_MS}ms → isError=${over.isError === true}，code=${errorCode(over)}`)
  console.log(`模型看到：${blocksToText(over.content)}`)
  console.log(`函数体照常跑过=${bodyOrder.includes('demo_budget_over')}，协作取消=${overEvidence?.sawAbort === true}`)
  assert(over.isError === true && errorCode(over) === 'TOOL_TIMEOUT', '超预算应当以 TOOL_TIMEOUT 结算')
  assert(blocksToText(over.content) === `Error: tool call timed out after ${String(overBudgetMs)}ms`, 'TOOL_TIMEOUT 文案应带预算毫秒数')
  assert(bodyOrder.includes('demo_budget_over') && overEvidence?.sawAbort === true, '协作工具应当先看到 abort，再被替换成 TOOL_TIMEOUT')

  const under = await executeTool(ctx, 'demo_budget_under', {})
  const underEvidence = budgetEvidence['demo_budget_under']
  console.log(`未超预算：budget=${underBudgetMs}ms，body 目标=${BUDGET_BODY_MS}ms → isError=${under.isError === true}，code=${errorCode(under) ?? '(无)'}`)
  assert(under.isError !== true && underEvidence?.sawAbort === false, '预算够用时原样通过，函数体不应被打断')
  assert(blocksToText(under.content) === 'demo_budget_under body ran', '未超时的结果保持工具自己的渲染')
  console.log(`边界：同一段 ${BUDGET_BODY_MS}ms 函数体，${overBudgetMs}ms 预算超时、${underBudgetMs}ms 预算通过`)

  // timeout-policy 只包「声明了 timeoutMs」的工具：没声明的没有默认预算。
  // [K9] 预算是执行侧元数据：ctx.tools.get() 读不到预算就原样 next()——
  // 没有注册域默认预算；预算也不进模型 schema（projectToolSchema() 只白名单三个字段）。
  const echoBudget = ctx.tools.get('demo_echo')?.timeoutMs
  console.log(`未声明预算：demo_echo.timeoutMs=${String(echoBudget)}（不设截止时间）`)
  assert(echoBudget === undefined, 'demo_echo 不应声明 timeoutMs')

  // 调用方先取消 ≠ 插件自己的截止时间：分类码按 TOOL_TIMEOUT 作用域。
  // [K10] 调用方先取消 ≠ 插件超时：deadline() 的分类码按 TOOL_TIMEOUT 作用域，
  // 只认插件自己的计时器——调用方 abort() 的结算码是 ABORTED。
  const controller = new AbortController()
  const pending = executeTool(ctx, 'demo_budget_under', {}, undefined, controller.signal)
  setTimeout(() => controller.abort('caller cancelled'), 10)
  const aborted = await pending
  console.log(`调用方先取消：code=${errorCode(aborted)}（不是 TOOL_TIMEOUT——插件只认自己的计时器）`)
  assert(errorCode(aborted) === 'ABORTED', '调用方先取消应当是 ABORTED，而不是 TOOL_TIMEOUT')
}

// ── S7：repeat-tool-reminder——第 3 次开始提醒，换工具即重置 ────────────────
console.log('\n=== S7 repeat-tool-reminder：重复调用提醒 ===')
{
  const repeat = await runScriptedTurn(ctx, REPEAT_MODEL, 'guardrail-demo-repeat')
  console.log(`repeat 路由：demo_echo 连打 5 次（第 2 次参数键序相反），提醒 × ${repeat.reminders.length}`)
  assert(repeat.turnEndReason === 'completed', 'repeat turn 应当正常收尾')
  assert(repeat.reminders.length === 2, '阈值 [3, 5] 只应在第 3、5 次提醒')

  const [gentle, detailed] = repeat.reminders
  assert(gentle !== undefined && detailed !== undefined, '两次提醒都应被注入')
  console.log(`第 3 次：summary=${String(gentle.summary)}，gentle 文案=${gentle.text.includes('repeating the exact same tool call')}`)
  assert(gentle.summary === 'demo_echo × 3', '第一次提醒的 summary 应是第 3 次')
  assert(!gentle.text.includes('consecutive_calls'), '第 3 次是 gentle 版，不列次数与参数')
  assert(detailed.summary === 'demo_echo × 5', '第二次提醒的 summary 应是第 5 次')
  console.log(`第 5 次：summary=${String(detailed.summary)}，点名工具与次数=${detailed.text.includes('- tool: demo_echo') && detailed.text.includes('consecutive_calls: 5')}`)
  assert(detailed.text.includes('consecutive_calls: 5'), '第 5 次是 detailed 版，应列出连击次数')
  assert(detailed.text.includes(`- arguments: ${REPEAT_CANONICAL_ARGUMENTS}`), 'detailed 版引用的是 key-sort 后的规范参数')
  console.log(`键序不同仍同链：引入参数=${REPEAT_CANONICAL_ARGUMENTS}`)

  // 注入位置：在第 N 个 tool/result 之后、下一条 assistant/message 之前——
  // 循环把 additionalContexts 缓冲到 next-step，下一步开头作为 user/message 落盘。
  // [K11] 提醒只加不改：它作为一条 user/message 落在下一步开头，不改写
  // tool/result，也不新增 session 事件类型——「加料」与「替换」是两回事。
  const before = repeat.types.slice(0, gentle.index).filter(type => type === 'tool/result').length
  const after = repeat.types.slice(gentle.index + 1)
  const nextAssistant = after.indexOf('assistant/message')
  const between = after.slice(0, nextAssistant < 0 ? undefined : nextAssistant).filter(type => type === 'tool/result').length
  console.log(`注入位置：第 ${before} 个 tool/result 之后、下一条 assistant/message 之前（中间无 tool/result=${between === 0}）`)
  assert(before === 3 && nextAssistant >= 0 && between === 0, '提醒应落在第 3 个工具结果之后、下一次模型回答之前')
  const detailedBefore = repeat.types.slice(0, detailed.index).filter(type => type === 'tool/result').length
  assert(detailedBefore === 5, '第二条提醒应落在第 5 个工具结果之后')

  // 提醒是附加消息，不是结果替换：tool/result 仍是工具自己的输出。
  console.log(`工具结果未被改写：${String(repeat.toolResults[0])}（× ${repeat.toolResults.length}）`)
  assert(repeat.toolResults.length === 5 && repeat.toolResults.every(text => text === 'echo: same call'), '提醒不应改写 tool/result')

  const switched = await runScriptedTurn(ctx, SWITCH_MODEL, 'guardrail-demo-switch')
  // [K12] 重复链按 (工具名, 规范化参数) 记账：键序不同仍算同一次调用
  // （JSON.parse 后按 key 排序再比），换工具即换键——链从 1 重新计数，0 条提醒。
  console.log(`switch 路由：echo → echo → demo_alt → echo → echo，工具结果=${switched.toolResults.join(' / ')}`)
  console.log(`换工具后提醒 × ${switched.reminders.length}`)
  assert(switched.turnEndReason === 'completed', 'switch turn 应当正常收尾')
  assert(switched.toolResults.length === 5 && switched.toolResults[2] === 'alt: other call', 'switch 路由应当真的换了工具')
  assert(switched.reminders.length === 0, '换工具后链重置，不应提醒')
}

await askHandle.dispose()
await ctx.fiber.dispose()
process.stdout.write = originalWrite
console.log('\nGUARDRAIL_DEMO_OK')