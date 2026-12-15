/**
 * index.ts —— `pnpm run scenarios` / `pnpm run scenarios:bun` 的入口。
 *
 * 只做三件事：跑 `runScenarioSuite()`、把五个事实块打印出来、以
 * `SCENARIOS_OK packages=5` 收尾。断言不在这里——`src/scenarios/five-packages.test.ts`
 * 用同一份报表做硬断言；这里负责让"包真的被驱动过"可见、可读、可留档。
 *
 * 与 `src/cli/bin.ts` 分开是刻意的：`chat`/`info`/`sessions`/`traj` 的行为
 * 与装配清单是本示例的主线，场景入口不往那几个子命令里塞分支。
 *
 * 输出里不出现会话 id、时间戳、临时 home 路径：Node 与 Bun 除首行 runtime 标识
 * 外应逐行一致（`SCENARIOS_OK` 之后由脚本自行比较）。
 *
 * 出题意图：让学习者看清「离线场景怎么当入口」——第五条入口独立于 chat / info
 *   / sessions / traj，主线行为一点不改；场景与测试共用同一份事实。
 * 知识点锚点：[K19] 场景与测试共用同一份事实 ｜ [K20] 场景走独立入口
 *
 * @module dsh-chat-demo/scenarios
 */
import { line, style } from '../cli/term.ts'
import { PLAN_POLICY_MARKER } from './scripted.ts'
import { runScenarioSuite } from './suite.ts'

/** 首行 runtime 标识（与其余 `:bun` 脚本的约定一致：只差这一行）。 */
function runtimeLabel(): string {
  return process.versions.bun === undefined ? `node ${process.version}` : `bun ${process.versions.bun}`
}

/** 是/否。 */
function yesNo(value: boolean): string {
  return value ? '是' : '否'
}

/** 把文本包成引号，空串给出明确占位。 */
function quoted(text: string): string {
  return text === '' ? '(空)' : `「${text}」`
}

// [K20] 场景走独立入口：`pnpm run scenarios` 是第五条入口，刻意不往
  // `src/cli/bin.ts` 里加分支——chat / info / sessions / traj 的行为保持原样。
async function main(): Promise<void> {
  line(`runtime = ${runtimeLabel()}`)
  line()
  line(style.bold('dsh-chat-demo · TODO §3「挂上但没演」的五个包'))
  line(style.dim('离线：scenario-scripted 路由顶替模型，临时 .dsh-home，不需要任何 key。'))
  line(style.dim('每条路径都走包的官方入口：服务 API / 斜杠命令 / 工具 / 投影注册表 / 缓存域。'))

  // [K19] 场景与测试共用同一份事实：打印的就是测试钉住的那些数字，
  // `SCENARIOS_OK packages=5` 是机器可读判据。
  const report = await runScenarioSuite()

  // ── 1 plan-mode ──
  line()
  line(style.bold('[1/5] plan-mode —— /plan 命令、plan:policy 提示段、exit_plan_mode 审批'))
  line(`  plan:policy 提示段   ${style.dim('请求里出现')} ${quoted(PLAN_POLICY_MARKER)}`)
  line(`  开计划模式前          提示段 ${yesNo(report.plan.beforeRequestHasPolicy)} · 工具表含 exit_plan_mode ${yesNo(
    report.plan.beforeToolNames.includes('exit_plan_mode'),
  )}`)
  line(`  /plan                ${quoted(report.plan.commandOnText)}`)
  line(`  plan 投影（进入后）   ${JSON.stringify(report.plan.projectionOn)}`)
  line(`  开计划模式后          提示段 ${yesNo(report.plan.afterRequestHasPolicy)} · 工具表含 exit_plan_mode ${yesNo(
    report.plan.afterToolNames.includes('exit_plan_mode'),
  )}`)
  line(`  审批提问 id          ${report.plan.reviewQuestionIds.join(', ') || '(无)'}`)
  line(`  exit_plan_mode 结果  ${quoted(report.plan.exitToolResultText)}`)
  line(`  plan/mode 事件        ${report.plan.planModeEvents.map((active) => `active:${active}`).join(' → ')}`)
  line(`  批准后那一步          提示段 ${yesNo(report.plan.afterApprovalRequestHasPolicy)}（退出后不再进请求）`)
  line(`  plan 投影（批准后）   ${JSON.stringify(report.plan.projectionAfter)}`)
  line(`  /plan off（已退出）   ${quoted(report.plan.commandOffWhenInactive)}`)

  // ── 2 message-feedback ──
  line()
  line(style.bold('[2/5] message-feedback —— put / list / 版本冲突 / note 上限 / delete'))
  line(`  目标助手消息          assistant/message.id（会话日志里派生，length=${report.feedback.messageId.length}）`)
  line(`  put                  ${report.feedback.putOk ? 'ok' : 'rejected'} · rating=${report.feedback.rating} · note=${report.feedback.noteBytes} 字节`)
  line(`  list                 ${report.feedback.listCount} 条 · rating=${report.feedback.rating}`)
  line(`  再 put（换 rating）   rating=${report.feedback.updatedRating} · createdAt 保留 ${yesNo(
    report.feedback.createdAtPreserved,
  )} · version 换新 ${yesNo(report.feedback.versionAdvanced)}`)
  line(`  旧版本再 put          ${report.feedback.staleVersionCode}`)
  line(`  空白 note            ${report.feedback.blankNoteCode}`)
  line(`  超长 note（5000 字节） ${report.feedback.tooLargeCode}${
    report.feedback.tooLargeMaxBytes === undefined ? '' : `（maxBytes=${report.feedback.tooLargeMaxBytes}）`
  }`)
  line(`  不存在的 messageId    ${report.feedback.missingMessageCode}`)
  line(`  不存在的 sessionId    ${report.feedback.missingSessionCode}`)
  line(`  delete               absent=${yesNo(report.feedback.deleteOk)} · 删除后 list=${report.feedback.listAfterDelete} 条`)
  line(`  会话日志              ${report.feedback.logEventTypes.join(' / ') || '(无)'}`)
  line(`  模型可见历史            ${report.feedback.feedbackOnSurface ? '含 feedback/*（不符合 log-only）' : '不含 feedback/*（log-only）'}`)
  line(
    `  agent 释放后再读     ${report.feedback.afterReleaseCode}（message-feedback 只服务 live 会话）`,
  )

  // ── 3 session-turn-outline ──
  line()
  line(style.bold('[3/5] session-turn-outline —— turnOutline 投影（整段日志折叠）'))
  line(`  turn 数               ${report.outline.turnCount}`)
  report.outline.prompts.forEach((prompt, index) => {
    line(`  turn ${index + 1}                prompt=${quoted(prompt)} response=${quoted(report.outline.responses[index] ?? '')}`)
  })
  line(`  按 turn 递增          ${yesNo(report.outline.seqIncreasing)}（seq 是跳转用的装载锚点）`)

  // ── 4 session-projection-cache ──
  line()
  line(style.bold('[4/5] session-projection-cache —— 持久化行、缓存读面、cold 读'))
  line(`  域文档                storages/session_projcache/sessions/<session>.json 存在 ${yesNo(report.cache.documentExists)}`)
  line(`  turn 1 后缓存行       turnOutline ${report.cache.outlineAfterFirstTurn} 条（只折到 turn 1）`)
  line(`  turn 2 后缓存行       turnOutline ${report.cache.outlineAfterSecondTurn} 条`)
  line(`  缓存读面的键          ${report.cache.cachedKeys.length} 个（${report.cache.cachedKeys.slice(0, 6).join(' / ')} …）`)
  line(`  cold 读 == live 读    turnOutline ${yesNo(report.cache.coldMatchesLiveOutline)} · title ${yesNo(
    report.cache.coldMatchesLiveTitle,
  )}`)
  line(`  同 id 不同生命周期     缓存拒绝 ${yesNo(report.cache.staleLifecycleRejected)}（id 是槽位，不是生命周期）`)

  // ── 5 session-title-first-prompt-llm ──
  line()
  line(style.bold('[5/5] session-title-first-prompt-llm —— refresh() → 模型调用 → session/title'))
  line(`  标题                  ${quoted(report.title.title)}`)
  line(`  source                ${report.title.sourceKind} / ${report.title.providerId || '(无)'}`)
  line(`  模型路由              ${report.title.route || '(无)'}`)
  line(`  title-llm-request     ${report.title.requestEvents >= 1 ? '有' : '无'} · maxTokens=${report.title.maxTokens ?? '?'} · system 带标题指令 ${yesNo(
    report.title.systemMentionsTitle,
  )}`)

  line()
  line('SCENARIOS_OK packages=5')
}

main().catch((error: unknown) => {
  line(style.red(`✗ ${error instanceof Error ? error.message : String(error)}`))
  process.exitCode = 1
})
