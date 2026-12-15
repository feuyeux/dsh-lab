/**
 * five-packages.test.ts —— TODO §3 五个「挂上但没演」包的行为断言。
 *
 * 这条测试与 `pnpm run scenarios` 共用 `runScenarioSuite()`：同一份驱动、同一份
 * 事实，场景负责"看得见"，这里负责"改坏了会红"。它跑的是真实装配树（89 行
 * `cordis.patch.yml` + 官方 `boot()`），只把模型换成本地脚本化路由——所以
 * `/plan`、`exit_plan_mode` 的审批提问、投影折叠、缓存落盘全都是真路径，
 * 且不需要 key。
 *
 * 反向验证：把 suite 里对应的驱动删掉/改坏（例如不注册审批回答器、不写缓存、
 * 把标题 provider 的路由换错），对应测试即失败——不是靠"函数返回 true"自证。
 *
 * 出题意图：让学习者看清「场景不是演示，是断言」——场景打印的数字与这里钉住
 *   的数字来自同一份事实，所以改坏驱动就一定会红，而不会悄悄换个说法。
 * 知识点锚点：[K19] 场景与测试共用同一份事实
 *
 * @module dsh-chat-demo/scenarios/five-packages.test
 */
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { before, test } from 'node:test'
import {
  FEEDBACK_NOTE,
  FIRST_PROMPT,
  SECOND_PROMPT,
  type ScenarioReport,
  runScenarioSuite,
} from './suite.ts'
import {
  FIRST_ANSWER,
  MAIN_MODEL,
  SCRIPTED_PROVIDER,
  SECOND_ANSWER,
  TITLE_TEXT,
} from './scripted.ts'

/** 整棵树只启动一次：五个测试共享同一份场景事实。 */
let report: ScenarioReport

// [K19] 场景与测试共用同一份事实：这份 report 就是 `pnpm run scenarios` 打印的
  // 那一份——场景里看到的数字，就是这里钉住的数字，不存在"文档写了一套、测试
  // 测另一套"。整棵树只启动一次，五个测试共享同一份事实。
before(async () => {
  report = await runScenarioSuite()
})

test('plan-mode：/plan 让 plan:policy 进请求，exit_plan_mode 审批后 plan/mode 回到 false', () => {
  // 进入之前：提示段与退出工具都不该出现在请求里。
  assert.equal(report.plan.beforeRequestHasPolicy, false)
  assert.equal(report.plan.beforeToolNames.includes('exit_plan_mode'), false)

  // 命令入口：dsh-plan-mode 注册的 /plan。
  assert.equal(report.plan.commandOnText, 'Plan mode on. Use /plan off to leave.')
  assert.deepEqual(report.plan.projectionOn, { active: true, pending: false })

  // 进入之后：部署方配置的 section 真的进了模型请求，退出工具被准入。
  assert.equal(report.plan.afterRequestHasPolicy, true)
  assert.equal(report.plan.afterToolNames.includes('exit_plan_mode'), true)

  // 工具入口：exit_plan_mode 走 user-questions 审批，批准后写 plan/mode。
  assert.deepEqual(report.plan.reviewQuestionIds, ['plan-review'])
  assert.match(report.plan.exitToolResultText, /Plan approved/)
  assert.deepEqual(report.plan.planModeEvents, [true, false])
  // plan/mode=false 在审批后写入；同一 turn 的收尾请求仍带着本 turn 开始时捕获的提示段，
  // 下一次 turn 才不再携带——所以这里断言的是「投影已关闭 + 当前 turn 的请求保持原样」。
  assert.equal(report.plan.afterApprovalRequestHasPolicy, true)
  assert.deepEqual(report.plan.projectionAfter, { active: false, pending: false })
  assert.equal(report.plan.commandOffWhenInactive, 'Plan mode is already inactive.')
})

test('message-feedback：put/list/版本冲突/note 上限/delete 都落进会话日志', () => {
  assert.equal(report.feedback.putOk, true)
  assert.equal(report.feedback.rating, 'positive')
  assert.equal(report.feedback.noteBytes, Buffer.byteLength(FEEDBACK_NOTE, 'utf8'))
  assert.equal(report.feedback.listCount, 1)

  // 换 rating 是一次实质更新：createdAt 复用，version 换新。
  assert.equal(report.feedback.updatedRating, 'negative')
  assert.equal(report.feedback.createdAtPreserved, true)
  assert.equal(report.feedback.versionAdvanced, true)

  // 五类业务失败都按稳定错误码返回，不是抛异常。
  assert.equal(report.feedback.staleVersionCode, 'version-conflict')
  assert.equal(report.feedback.blankNoteCode, 'note-blank')
  assert.equal(report.feedback.tooLargeCode, 'note-too-large')
  assert.equal(report.feedback.tooLargeMaxBytes, 4096)
  assert.equal(report.feedback.missingMessageCode, 'target-not-found')
  assert.equal(report.feedback.missingSessionCode, 'session-not-found')

  // 删除幂等，且反馈只进日志、不进模型可见历史。
  assert.equal(report.feedback.deleteOk, true)
  assert.equal(report.feedback.listAfterDelete, 0)
  assert.deepEqual(report.feedback.logEventTypes, [
    'feedback/message-put',
    'feedback/message-put',
    'feedback/message-delete',
  ])
  assert.equal(report.feedback.feedbackOnSurface, false)

  // 释放 agent 后不再有「冷路径写句柄」：message-feedback 只服务 live 会话。
  assert.equal(report.feedback.afterReleaseCode, 'session-not-found')
})

test('session-turn-outline：turnOutline 折出两条 turn 的提示词与回答预览', () => {
  assert.equal(report.outline.turnCount, 2)
  assert.deepEqual(report.outline.prompts, [FIRST_PROMPT, SECOND_PROMPT])
  assert.deepEqual(report.outline.responses, [FIRST_ANSWER, SECOND_ANSWER])
  assert.equal(report.outline.seqIncreasing, true)
})

test('session-projection-cache：行落盘、cold 读等于 live 读、生命周期不匹配不吃缓存', () => {
  assert.equal(report.cache.documentExists, true)
  assert.equal(report.cache.outlineAfterFirstTurn, 1)
  assert.equal(report.cache.outlineAfterSecondTurn, 2)

  // 列表读面服务的是版本匹配的完整行；plan / title / turnOutline 都在。
  assert.ok(report.cache.cachedKeys.includes('turnOutline'))
  assert.ok(report.cache.cachedKeys.includes('plan'))
  assert.ok(report.cache.cachedKeys.includes('title'))

  // 缓存只是折叠捷径：缓存行 + 尾部 replay 必须与 live 折叠逐字节一致。
  assert.equal(report.cache.coldMatchesLiveOutline, true)
  assert.equal(report.cache.coldMatchesLiveTitle, true)

  // 会话 id 是槽位，不是生命周期：同 id 不同 createdAt 的 header 不接受旧行。
  assert.equal(report.cache.staleLifecycleRejected, true)
})

test('session-title-first-prompt-llm：首条人类消息经模型 provider 生成并落 session/title', () => {
  assert.equal(report.title.title, TITLE_TEXT)
  assert.equal(report.title.sourceKind, 'provider')
  assert.equal(report.title.providerId, 'session-title-first-prompt-llm')
  assert.equal(report.title.route, `${SCRIPTED_PROVIDER}/${MAIN_MODEL}`)
  assert.ok(report.title.requestEvents >= 1)
  assert.equal(report.title.maxTokens, 4096)
  assert.equal(report.title.systemMentionsTitle, true)
})
