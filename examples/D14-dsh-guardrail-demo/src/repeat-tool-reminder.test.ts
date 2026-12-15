/**
 * repeat-tool-reminder.test.ts —— guard 组「重复调用提醒」策略的触发条件与注入点。
 *
 * 事实来源（只读）：`sources/deepseek-harness/packages/guard/repeat-tool-reminder/src/index.ts`
 *   - 只观察 `tools/post-execute`，按 (工具名, 深度 key-sort 后的参数) 记账；
 *   - 链长命中 thresholds 里的**精确值**才提醒：本例配置 [3, 5]，所以第 3 次 gentle、
 *     第 5 次 detailed，第 4 次反而沉默；
 *   - 提醒是 `additionalContexts` 里的一条 user/message（source kind
 *     `repeat-tool-reminder`、form `notice`、summary `<tool> × <count>`），
 *     循环把它缓冲到下一步开头落盘——它不改写 tool/result；
 *   - 换一个 tracked 工具就换键，链从 1 重新计数。
 *
 * 场景由脚本化 LlmAdapter 驱动真实 turn（离线）：`repeat` 连打 5 次同一调用，
 * `switch` 是 echo → echo → demo_alt → echo → echo。
 *
 * @module dsh-lab/d14/repeat-tool-reminder.test
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { REPEAT_CANONICAL_ARGUMENTS, REPEAT_MODEL, SWITCH_MODEL } from './seam.ts'
import { runScriptedTurn } from './session-probe.ts'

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

test('repeat-tool-reminder：第 3 次注入 gentle、第 5 次注入 detailed，落点在第 N 个 tool/result 之后', async () => {
  await withTree(async (ctx) => {
    const probe = await runScriptedTurn(ctx, REPEAT_MODEL, 'd14-test-repeat')
    assert.equal(probe.turnEndReason, 'completed', '重复调用不阻断 turn')
    assert.equal(probe.reminders.length, 2, '阈值 [3, 5] 只提醒两次：第 1/2/4 次沉默')

    const [gentle, detailed] = probe.reminders
    assert.ok(gentle !== undefined && detailed !== undefined)
    assert.equal(gentle.summary, 'demo_echo × 3', '第一次提醒记在第 3 次')
    assert.match(gentle.text, /repeating the exact same tool call/, '第 3 次是 gentle 版')
    assert.ok(!gentle.text.includes('consecutive_calls'), 'gentle 版不列次数与参数')

    assert.equal(detailed.summary, 'demo_echo × 5', '第二次提醒记在第 5 次')
    assert.match(detailed.text, /consecutive_calls: 5/)
    assert.match(detailed.text, /- tool: demo_echo/)
    // 第 2 次调用的参数键序被脚本反转；detailed 里引用的仍是 key-sort 后的规范形式。
    assert.ok(
      detailed.text.includes(`- arguments: ${REPEAT_CANONICAL_ARGUMENTS}`),
      `detailed 引用规范参数 ${REPEAT_CANONICAL_ARGUMENTS}`,
    )

    // 注入点：提醒不是 tool/result 的替换，而是下一步开头的一条 user/message。
    const resultsBeforeFirst = probe.types.slice(0, gentle.index).filter(type => type === 'tool/result').length
    assert.equal(resultsBeforeFirst, 3, '第一条提醒落在第 3 个工具结果之后')
    const after = probe.types.slice(gentle.index + 1)
    const nextAssistant = after.indexOf('assistant/message')
    assert.ok(nextAssistant >= 0, '提醒之后还有下一次模型回答')
    assert.equal(
      after.slice(0, nextAssistant).filter(type => type === 'tool/result').length,
      0,
      '提醒与下一次回答之间没有工具结果——它就排在下一步请求前面',
    )
    assert.equal(
      probe.types.slice(0, detailed.index).filter(type => type === 'tool/result').length,
      5,
      '第二条提醒落在第 5 个工具结果之后',
    )

    // 提醒不改写结果：五次 tool/result 都是工具自己的输出。
    assert.deepEqual(probe.toolResults, Array.from({ length: 5 }, () => 'echo: same call'))
  })
})

test('repeat-tool-reminder：换工具后链重置，同样 5 次调用 0 提醒', async () => {
  await withTree(async (ctx) => {
    const probe = await runScriptedTurn(ctx, SWITCH_MODEL, 'd14-test-switch')
    assert.equal(probe.turnEndReason, 'completed')
    assert.deepEqual(probe.toolResults, [
      'echo: same call',
      'echo: same call',
      'alt: other call',
      'echo: same call',
      'echo: same call',
    ])
    // 两次 echo 后插一次 demo_alt：链键换了，echo 的连击从 1 重新计数，永远到不了 3。
    assert.equal(probe.reminders.length, 0, '换工具后不应提醒')
    assert.equal(probe.types.filter(type => type === 'tool/result').length, 5)
  })
})
