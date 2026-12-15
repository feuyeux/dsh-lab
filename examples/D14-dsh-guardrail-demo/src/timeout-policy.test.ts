/**
 * timeout-policy.test.ts —— guard 组「预算超时」策略的触发条件与决定形状。
 *
 * 事实来源（只读）：`sources/deepseek-harness/packages/guard/timeout-policy/src/index.ts`
 *   - 它包的是 `tools/execute`，按 `ctx.tools.get(name, agent)?.timeoutMs` 布截止时间；
 *   - 只对**声明了 timeoutMs** 的工具生效（没有默认预算）；
 *   - 截止时间先到时，下游协作取消 settle 之后，结果是**替换**出来的
 *     `Error: tool call timed out after <ms>ms` + `info.code = TOOL_TIMEOUT`；
 *   - 调用方自己的取消仍是 `ABORTED`（`timeoutOf` 用 TOOL_TIMEOUT 分类码作用域）。
 *
 * 断言的是边界而不是某次运行的毫秒数：两个预算探针的函数体都是 BUDGET_BODY_MS，
 * 唯一变量是声明的 timeoutMs（25ms 超、250ms 不超）。
 *
 * @module dsh-lab/d14/timeout-policy.test
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { blocksToText, executeTool } from './tools.ts'
import { BUDGET_BODY_MS, bodyOrder, budgetEvidence } from './seam.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

/** 每个用例一棵真实装配树（与 src/index.ts 同一份 cordis.patch.yml），结束一定 dispose。 */
async function withTree(run: (ctx: Context) => Promise<void>): Promise<void> {
  const ctx = await boot(
    'dsh-guardrail-demo', resolve(ROOT, 'cordis.yml'),
    loadOverlayPatches('dsh-guardrail-demo', resolve(ROOT, 'cordis.patch.yml')),
    undefined, new URL('..', import.meta.url).href,
  )
  try {
    await run(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

function errorCode(result: { isError?: boolean; error?: { info?: { code?: string } } }): string | undefined {
  return result.isError === true ? result.error?.info?.code : undefined
}

test('timeout-policy：同一段函数体 25ms 预算超时、250ms 预算通过，超时结果是 TOOL_TIMEOUT', async () => {
  await withTree(async (ctx) => {
    // 边界的两侧：两个工具的函数体时长相同，只有声明的预算不同。
    assert.equal(ctx.tools.get('demo_budget_over')?.timeoutMs, 25, '超时探针预算 25ms')
    assert.equal(ctx.tools.get('demo_budget_under')?.timeoutMs, 250, '通过探针预算 250ms')
    // 预算是执行侧元数据：模型拿到的 tool schema 只有 name/description/parameters。
    const overDefinition = ctx.tools.get('demo_budget_over')!
    const overSchema = projectToolSchema(overDefinition, false)
    assert.equal(Object.hasOwn(overSchema, 'timeoutMs'), false, 'timeoutMs 不应出现在模型可见的 schema 里')

    const over = await executeTool(ctx, 'demo_budget_over', {})
    assert.equal(errorCode(over), 'TOOL_TIMEOUT', '预算先到应当以 TOOL_TIMEOUT 结算，而不是 deny/cancel/提醒')
    assert.equal(blocksToText(over.content), `Error: tool call timed out after 25ms`, '模型看到的是带预算毫秒数的错误')
    assert.deepEqual(over.error?.info, { name: 'ToolTimeoutError', code: 'TOOL_TIMEOUT' })
    assert.equal(bodyOrder.includes('demo_budget_over'), true, '协作工具的函数体照常开始执行')
    assert.equal(budgetEvidence['demo_budget_over']?.sawAbort, true, '函数体先看到 exec.signal 的 abort，再由插件换结果')

    const under = await executeTool(ctx, 'demo_budget_under', {})
    assert.equal(under.isError, false, '预算够用时结果原样通过')
    assert.equal(blocksToText(under.content), 'demo_budget_under body ran')
    assert.equal(budgetEvidence['demo_budget_under']?.sawAbort, false, '函数体不应被打断')
    assert.equal(budgetEvidence['demo_budget_under']?.bodyMs >= BUDGET_BODY_MS - 10, true, '函数体确实睡满了目标时长')
  })
})

test('timeout-policy：未声明 timeoutMs 的工具没有截止时间，调用方先取消仍是 ABORTED', async () => {
  await withTree(async (ctx) => {
    assert.equal(ctx.tools.get('demo_echo')?.timeoutMs, undefined, '没有注册域的默认预算：不声明就不设截止时间')
    const echo = await executeTool(ctx, 'demo_echo', { text: 'no budget' })
    assert.equal(echo.isError, false)

    // 预算 250ms、函数体 60ms，但调用方 10ms 就取消：插件的计时器从未到点，
    // 所以结果保留执行器自己的 ABORTED，而不是 TOOL_TIMEOUT。
    const controller = new AbortController()
    const pending = executeTool(ctx, 'demo_budget_under', {}, undefined, controller.signal)
    setTimeout(() => controller.abort('caller cancelled'), 10)
    const aborted = await pending
    assert.equal(errorCode(aborted), 'ABORTED', '调用方取消不是插件超时')
    assert.equal(blocksToText(aborted.content), 'Error: tool call aborted')
  })
})
