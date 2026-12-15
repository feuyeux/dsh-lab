/**
 * suite.ts —— TODO §3 的五个「挂上但没演」包，在真实装配树上逐个驱动并收集事实。
 *
 * 这里的每条路径都走官方入口，没有一条是"直接改内部状态"：
 *
 *   plan-mode                      `/plan` 斜杠命令、`plan:policy` 提示段、
 *                                  `exit_plan_mode` 工具 + `user-questions` 审批
 *   message-feedback               `ctx.messageFeedback.put/list/delete`（落进会话日志）
 *   session-turn-outline           `ctx.sessionProjections.getProjections()` 的 `turnOutline` 键
 *   session-projection-cache       `ctx.sessionProjectionCache.write()` / 列表读面 /
 *                                  `checkpointRowsForHeader()` + 临时 home 下的域文档
 *   session-title-first-prompt-llm `ctx.sessionTitle.refresh()`（由包自己注册的 provider）
 *
 * 全部离线：一条 `scenario-scripted` 路由顶替模型，`/plan`、工具执行、审批提问、
 * 投影折叠、落盘、缓存读写都是真的。因此缺 key 也能跑；真实模型路径仍由
 * `pnpm start` 保持原有的 fail-loud。
 *
 * 为什么把"驱动 + 收集"和"打印"分开：同一份事实既给 `pnpm run scenarios`
 * 打印，也给 `src/scenarios/five-packages.test.ts` 断言——场景里看到的数字，
 * 就是测试里钉住的数字，不存在"文档写了一套、测试测另一套"。
 *
 * 出题意图：让学习者看清「离线路线怎么接进一棵真的服务树」——不新增装配行、
 *   临时 home、不碰真实网关，只在进程内注册一条脚本化路由。
 * 知识点锚点：[K16] 脚本化路由不进装配清单
 *
 * @module dsh-chat-demo/scenarios/suite
 */
import { Buffer } from 'node:buffer'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MessageId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types'
import '../services.ts'
import { bootChatDemo } from '../boot.ts'
import { MAIN_MODEL, PLAN_MODEL, SCRIPTED_PROVIDER, ScriptedLlmAdapter } from './scripted.ts'

/** 两个场景会话的固定 id（临时 home 每次新建，不会撞已有会话）。 */
export const MAIN_SESSION = SessionId('scenario-main')
export const PLAN_SESSION = SessionId('scenario-plan')

/** 人类输入（场景里的"用户说的话"）。 */
export const FIRST_PROMPT = '第一条人类消息：这里是什么工程？'
export const SECOND_PROMPT = '第二条：再看一眼模块结构。'
export const PLAN_PROMPT = '先看模块结构，给出计划。'

/** 反馈备注：UTF-8 字节数在报告里按实际值打印。 */
export const FEEDBACK_NOTE = '脚本化反馈：答案清楚'

/** 冷路径（agent 已释放，只剩持久化语料）的备注。 */
export const COLD_FEEDBACK_NOTE = '冷路径：反馈写进已持久化会话'

/** `plan` 投影的 wire 值。 */
export interface PlanView {
  readonly active: boolean
  readonly pending: boolean
}

/** plan-mode 场景的可观察事实。 */
export interface PlanFacts {
  /** 开计划模式之前的那次请求里，plan:policy 是否存在。 */
  readonly beforeRequestHasPolicy: boolean
  /** 开计划模式之前请求声明的工具名。 */
  readonly beforeToolNames: readonly string[]
  /** `/plan` 命令的返回文本。 */
  readonly commandOnText: string
  /** `/plan` 之后的 plan 投影。 */
  readonly projectionOn: PlanView
  /** 开计划模式之后那次请求里，plan:policy 是否存在。 */
  readonly afterRequestHasPolicy: boolean
  /** 开计划模式之后请求声明的工具名。 */
  readonly afterToolNames: readonly string[]
  /** `exit_plan_mode` 审批提问的问题 id（证明走的是 user-questions 通道）。 */
  readonly reviewQuestionIds: readonly string[]
  /** 审批通过后 `exit_plan_mode` 的工具结果文本。 */
  readonly exitToolResultText: string
  /** 会话日志里 `plan/mode` 事件的 active 序列。 */
  readonly planModeEvents: readonly boolean[]
  /** 批准之后那一步的请求里，plan:policy 是否还在。 */
  readonly afterApprovalRequestHasPolicy: boolean
  /** 批准之后的 plan 投影。 */
  readonly projectionAfter: PlanView
  /** 已经退出后再执行 `/plan off` 的返回文本（幂等文案）。 */
  readonly commandOffWhenInactive: string
}

/** message-feedback 场景的可观察事实。 */
export interface FeedbackFacts {
  /** 反馈挂到的助手消息 id（从会话日志的 assistant/message 派生）。 */
  readonly messageId: string
  /** 首次 put 的结果。 */
  readonly putOk: boolean
  /** 首次 put 的 rating。 */
  readonly rating: string
  /** 备注的 UTF-8 字节数。 */
  readonly noteBytes: number
  /** `list` 读回的条目数。 */
  readonly listCount: number
  /** 第二次 put（换 rating）后的 rating。 */
  readonly updatedRating: string
  /** 第二次 put 是否复用了 createdAt。 */
  readonly createdAtPreserved: boolean
  /** 第二次 put 是否换了 version。 */
  readonly versionAdvanced: boolean
  /** 旧版本再次 put 的失败码。 */
  readonly staleVersionCode: string
  /** 空白备注的失败码。 */
  readonly blankNoteCode: string
  /** 超长备注的失败码。 */
  readonly tooLargeCode: string
  /** 超长备注的字节上限。 */
  readonly tooLargeMaxBytes: number | undefined
  /** 不存在的 messageId 的失败码。 */
  readonly missingMessageCode: string
  /** 不存在的 sessionId 的失败码。 */
  readonly missingSessionCode: string
  /** 删除结果（`absent`）。 */
  readonly deleteOk: boolean
  /** 删除后 `list` 的条目数。 */
  readonly listAfterDelete: number
  /** 会话日志里 feedback 事件的类型序列。 */
  readonly logEventTypes: readonly string[]
  /** 模型可见历史（readSurface）里是否出现 feedback 事件。 */
  readonly feedbackOnSurface: boolean
  /** agent 释放后再读反馈：新服务要求会话 live，预期以 session-not-found 拒绝。 */
  readonly afterReleaseCode: string
}

/** session-turn-outline 场景的可观察事实。 */
export interface OutlineFacts {
  /** `turnOutline` 的条目数。 */
  readonly turnCount: number
  /** 每条 turn 的提示词预览。 */
  readonly prompts: readonly string[]
  /** 每条 turn 的回答预览。 */
  readonly responses: readonly string[]
  /** 第一条 turn 的 seq 是否小于第二条（大纲按 turn 递增）。 */
  readonly seqIncreasing: boolean
}

/** session-projection-cache 场景的可观察事实。 */
export interface CacheFacts {
  /** 缓存域是否在临时 home 下落了该会话的文档。 */
  readonly documentExists: boolean
  /** turn 1 后列表读面里 turnOutline 的条目数。 */
  readonly outlineAfterFirstTurn: number
  /** turn 2 后列表读面里 turnOutline 的条目数。 */
  readonly outlineAfterSecondTurn: number
  /** 列表读面返回的投影键。 */
  readonly cachedKeys: readonly string[]
  /** cold 读（缓存行 + 尾部 replay）与 live 读的 turnOutline 是否逐字节一致。 */
  readonly coldMatchesLiveOutline: boolean
  /** cold 读与 live 读的 title 是否一致。 */
  readonly coldMatchesLiveTitle: boolean
  /** 同 id、不同 createdAt 的 header 是否被缓存拒绝。 */
  readonly staleLifecycleRejected: boolean
}

/** session-title-first-prompt-llm 场景的可观察事实。 */
export interface TitleFacts {
  /** 最终标题文本。 */
  readonly title: string
  /** 标题来源种类（provider / fallback / user）。 */
  readonly sourceKind: string
  /** 生成标题的 provider id。 */
  readonly providerId: string
  /** 标题调用使用的模型路由。 */
  readonly route: string
  /** 标题调用在会话日志里留下的 `session/title-llm-request` 条数。 */
  readonly requestEvents: number
  /** 该请求记录的 maxTokens。 */
  readonly maxTokens: number | undefined
  /** 该请求的 system 是否带标题指令。 */
  readonly systemMentionsTitle: boolean
}

/** 五个场景的完整事实。 */
export interface ScenarioReport {
  readonly plan: PlanFacts
  readonly feedback: FeedbackFacts
  readonly outline: OutlineFacts
  readonly cache: CacheFacts
  readonly title: TitleFacts
}

/** 把 `ctx.planMode.get()` 的返回值折成稳定的 wire 形状。 */
function planViewOf(value: { active: boolean; pending?: boolean }): PlanView {
  return { active: value.active, pending: value.pending === true }
}

/** 人类输入消息。 */
function humanMessage(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** 读一次会话日志（走 sessionQuery 的 replay 校验面，不碰同步读接口）。 */
async function readStored(
  ctx: Context,
  sessionId: SessionId,
): Promise<{ header: SessionHeader; events: readonly SessionEvent[] }> {
  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  return { header: snapshot.session, events: snapshot.events }
}

/** 从会话日志里取第一条 `assistant/message` 的 message id。 */
function firstAssistantMessageId(events: readonly SessionEvent[]): string {
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    const data = event.data as { message?: { id?: string } }
    if (typeof data.message?.id === 'string' && data.message.id !== '') return data.message.id
  }
  throw new Error('scenarios: 会话日志里没有 assistant/message，无法演示 message-feedback')
}

/** 执行一条斜杠命令，取返回文本；命令未注册或失败时直接报错（不做静默兜底）。 */
async function runCommand(ctx: Context, agent: Agent, text: string): Promise<string> {
  const execution = await ctx.commands.execute(agent, text, [], new AbortController().signal)
  if (execution === undefined) throw new Error(`scenarios: 命令未注册或未执行：${text}`)
  const result = execution.result
  if (result.kind === 'error') throw new Error(`scenarios: 命令 ${text} 失败：${result.text ?? ''}`)
  return result.text ?? ''
}

/** 取 `turnOutline` 的值（类型收窄成场景要打印/断言的字段）。 */
function outlineOf(value: unknown): readonly { turn: number; seq: number; prompt: string; response: string }[] {
  // 新投影状态是 { turns, draft }；旧版直接是数组。
  if (Array.isArray(value)) return value as readonly { turn: number; seq: number; prompt: string; response: string }[]
  return ((value as { turns?: readonly { turn: number; seq: number; prompt: string; response: string }[] } | undefined)?.turns ?? [])
}

/**
 * 在临时 `.dsh-home` 里跑完五个场景，返回观察事实。
 *
 * 调用方拿到的是**已释放**的服务树留下的纯数据：`finally` 里先释放 agent、
 * 再卸载整棵树、最后删临时 home。抛错即失败（不吞异常）。
 *
 * @returns 五个包的事实快照。
 */
export async function runScenarioSuite(): Promise<ScenarioReport> {
  const home = mkdtempSync(join(tmpdir(), 'd15-scenarios-'))
  const previousChatHome = process.env.DSH_CHAT_HOME
  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_CHAT_HOME = home
  const demo = await bootChatDemo()
  const ctx = demo.ctx
  const adapter = new ScriptedLlmAdapter()
  // [K16] 脚本化路由不进装配清单：`ctx.llm.registerAdapter()` 是**服务 API**，
  // 路由只活在场景进程里、finally 里就回收——所以 `pnpm run info` 的路由清单、
  // 工具目录与真实对话路径都保持原样，本示例"零 ctx.plugin()"的结论也不变。
  const releaseAdapter = ctx.llm.registerAdapter([SCRIPTED_PROVIDER], adapter)

  try {
    // ── 会话 A：两轮普通对话（outline 需要两个 turn；feedback 要一条助手消息）──
    const mainHandle = await ctx.agents.create({
      sessionId: MAIN_SESSION,
      meta: { cwd: process.cwd() },
      agentOptions: { provider: SCRIPTED_PROVIDER, model: MAIN_MODEL },
    })
    const mainAgent = mainHandle.agent
    mainAgent.followup(humanMessage(FIRST_PROMPT))
    await mainAgent.whenIdle()

    // ── 包 5：标题 provider。refresh() 调的是包自己注册的 provider ──
    const title = await ctx.sessionTitle.refresh(mainAgent.session)
    if (title === undefined) throw new Error('scenarios: sessionTitle.refresh() 没有产出标题')
    const titleRoute = title.source.kind === 'provider' && title.source.model !== undefined
      ? `${title.source.model.provider}/${title.source.model.model}`
      : ''

    const afterFirst = await readStored(ctx, MAIN_SESSION)

    // ── 包 2：message-feedback。目标消息来自刚跑完的 turn ──
    const messageId = MessageId(firstAssistantMessageId(afterFirst.events))
    const put = await ctx.messageFeedback.put({
      sessionId: MAIN_SESSION,
      messageId,
      rating: 'positive',
      note: FEEDBACK_NOTE,
      ifVersion: null,
    })
    if (!put.ok) throw new Error(`scenarios: 首次 messageFeedback.put 被拒：${put.error.code}`)
    const listed = await ctx.messageFeedback.list({ sessionId: MAIN_SESSION })

    const updated = await ctx.messageFeedback.put({
      sessionId: MAIN_SESSION,
      messageId,
      rating: 'negative',
      ifVersion: put.value.version,
    })
    if (!updated.ok) throw new Error(`scenarios: 第二次 messageFeedback.put 被拒：${updated.error.code}`)
    const stale = await ctx.messageFeedback.put({
      sessionId: MAIN_SESSION,
      messageId,
      rating: 'positive',
      ifVersion: put.value.version,
    })
    const blank = await ctx.messageFeedback.put({
      sessionId: MAIN_SESSION,
      messageId,
      rating: 'positive',
      note: '   ',
      ifVersion: null,
    })
    const tooLarge = await ctx.messageFeedback.put({
      sessionId: MAIN_SESSION,
      messageId,
      rating: 'positive',
      note: 'x'.repeat(5000),
      ifVersion: null,
    })
    const missingMessage = await ctx.messageFeedback.put({
      sessionId: MAIN_SESSION,
      messageId: MessageId('no-such-message'),
      rating: 'positive',
      ifVersion: null,
    })
    // list 的结果只有成功分支；会话不存在会直接抛错（RemoteError code=session/not-found）。
    let missingSessionCode = 'not-rejected'
    try {
      await ctx.messageFeedback.list({ sessionId: SessionId('no-such-session') })
    } catch (error) {
      const code = (error as { code?: unknown }).code
      missingSessionCode = String(code ?? 'threw').replaceAll('/', '-')
    }
    const deleted = await ctx.messageFeedback.delete({
      sessionId: MAIN_SESSION,
      messageId,
      ifVersion: updated.value.version,
    })
    const listedAfterDelete = await ctx.messageFeedback.list({ sessionId: MAIN_SESSION })

    const afterFeedback = await readStored(ctx, MAIN_SESSION)
    const surface = await ctx.sessionQuery.readSurface(MAIN_SESSION)

    // ── 包 4：投影缓存。turn 1 后写一次，此时缓存只到 turn 1 ──
    // checkpointRowsForHeader 是列表读面：返回行表，每行是 { ver, seq, val }。
    const rowsOf = (header: typeof mainAgent.session.header) => {
      const rows = ctx.sessionProjectionCache.checkpointRowsForHeader(header)
      if (rows === undefined) return undefined
      return {
        rows,
        values: Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, row.val])),
      }
    }
    await ctx.sessionProjectionCache.write(mainAgent.session)
    const cachedAfterFirst = rowsOf(mainAgent.session.header)
    if (cachedAfterFirst === undefined) throw new Error('scenarios: turn 1 后投影缓存没有行')
    const documentPath = join(home, 'storages', 'session_projcache', 'sessions', `${MAIN_SESSION}.json`)

    // ── 会话 A 的 turn 2：给 turnOutline 第二个 turn ──
    mainAgent.followup(humanMessage(SECOND_PROMPT))
    await mainAgent.whenIdle()
    await ctx.sessionProjectionCache.write(mainAgent.session)

    const afterSecond = await readStored(ctx, MAIN_SESSION)
    const titleRequest = afterSecond.events.find((event) => String(event.type) === 'session/title-llm-request')
    const liveSnapshot = ctx.sessionProjections.getProjections(mainAgent.session, ['turnOutline', 'title'])
    const liveOutline = outlineOf(liveSnapshot.values.turnOutline)
    const cachedAfterSecond = rowsOf(mainAgent.session.header)
    if (cachedAfterSecond === undefined) throw new Error('scenarios: turn 2 后投影缓存没有行')
    const cold = cachedAfterSecond
    const coldOutline = outlineOf(cold.values.turnOutline)
    const staleLifecycle = rowsOf({
      ...mainAgent.session.header,
      createdAt: mainAgent.session.header.createdAt + 1,
    })

    // ── 包 2 续：释放 agent 后再读。message-feedback 只服务 live 会话：
    //    旧版「冷路径写句柄」已移除，这里验证它会以 session-not-found 明确拒绝。
    if (!(await ctx.sessions.flush(mainAgent.session))) {
      throw new Error('scenarios: 会话 A 没有持久化写手')
    }
    await mainHandle.dispose()
    let afterReleaseCode = 'not-rejected'
    try {
      await ctx.messageFeedback.list({ sessionId: MAIN_SESSION })
    } catch (error) {
      const code = (error as { code?: unknown }).code
      afterReleaseCode = String(code ?? 'threw').replaceAll('/', '-')
    }

    // ── 会话 B：计划模式（/plan 命令 → 请求带提示段 → exit_plan_mode 审批）──
    const reviewQuestionIds: string[] = []
    const planHandle = await ctx.agents.create({
      sessionId: PLAN_SESSION,
      meta: { cwd: process.cwd() },
      agentOptions: { provider: SCRIPTED_PROVIDER, model: PLAN_MODEL },
      setup: (agentCtx) => {
        agentCtx.on('user-questions/request', (async (request: AskUserQuestionRequestEvent) => {
          for (const question of request.questions) reviewQuestionIds.push(question.id)
          return {
            answers: request.questions.map((question) => ({
              id: question.id,
              selected: ['Approve'],
            })),
          }
        }) as never)
      },
    })
    const planAgent = planHandle.agent

    // 计划模式之前的 turn：同一会话里"请求没有 plan:policy"的对照。
    planAgent.followup(humanMessage(FIRST_PROMPT))
    await planAgent.whenIdle()
    const requestsBeforePlan = adapter.requests.filter(
      (request) => request.purpose === undefined && request.model === PLAN_MODEL,
    ).length

    const commandOnText = await runCommand(ctx, planAgent, '/plan')
    const projectionOn = planViewOf(ctx.planMode.get(planAgent))

    planAgent.followup(humanMessage(PLAN_PROMPT))
    await planAgent.whenIdle()

    const planRequests = adapter.requests.filter(
      (request) => request.purpose === undefined && request.model === PLAN_MODEL,
    )
    const beforeRequest = planRequests[0]
    const afterRequest = planRequests[requestsBeforePlan]
    const afterApprovalRequest = planRequests[requestsBeforePlan + 1]
    if (beforeRequest === undefined || afterRequest === undefined || afterApprovalRequest === undefined) {
      throw new Error('scenarios: 计划模式场景没有采到三次请求')
    }

    const planLog = await readStored(ctx, PLAN_SESSION)
    const planModeEvents = planLog.events
      .filter((event) => event.type === 'plan/mode')
      .map((event) => (event.data as { active: boolean }).active)
    const exitResult = planLog.events
      .filter((event) => event.type === 'tool/result')
      .map((event) => {
        const message = (event.data as { message?: { content?: readonly { type: string; text?: string }[] } }).message
        return (message?.content ?? []).map((block) => block.text ?? '').join(' ')
      })[0]
    if (exitResult === undefined) throw new Error('scenarios: 计划模式场景没有工具结果')
    const projectionAfter = planViewOf(ctx.planMode.get(planAgent))
    const commandOffWhenInactive = await runCommand(ctx, planAgent, '/plan off')

    await planHandle.dispose()

    return {
      plan: {
        beforeRequestHasPolicy: beforeRequest.carriesPlanPolicy,
        beforeToolNames: beforeRequest.toolNames,
        commandOnText,
        projectionOn,
        afterRequestHasPolicy: afterRequest.carriesPlanPolicy,
        afterToolNames: afterRequest.toolNames,
        reviewQuestionIds,
        exitToolResultText: exitResult,
        planModeEvents,
        afterApprovalRequestHasPolicy: afterApprovalRequest.carriesPlanPolicy,
        projectionAfter,
        commandOffWhenInactive,
      },
      feedback: {
        messageId,
        putOk: put.ok,
        rating: put.value.rating,
        noteBytes: Buffer.byteLength(FEEDBACK_NOTE, 'utf8'),
        listCount: listed.value.items.length,
        updatedRating: updated.value.rating,
        createdAtPreserved: updated.value.createdAt === put.value.createdAt,
        versionAdvanced: updated.value.version !== put.value.version,
        staleVersionCode: stale.ok ? 'not-rejected' : stale.error.code,
        blankNoteCode: blank.ok ? 'not-rejected' : blank.error.code,
        tooLargeCode: tooLarge.ok ? 'not-rejected' : tooLarge.error.code,
        tooLargeMaxBytes: tooLarge.ok || tooLarge.error.code !== 'note-too-large' ? undefined : tooLarge.error.maxBytes,
        missingMessageCode: missingMessage.ok ? 'not-rejected' : missingMessage.error.code,
        missingSessionCode,
        deleteOk: deleted.ok && deleted.value.absent,
        listAfterDelete: listedAfterDelete.value.items.length,
        logEventTypes: afterFeedback.events
          .filter((event) => event.type.startsWith('feedback/'))
          .map((event) => event.type),
        feedbackOnSurface: surface.events.some((event) => event.type.startsWith('feedback/')),
        afterReleaseCode,
      },
      outline: {
        turnCount: liveOutline.length,
        prompts: liveOutline.map((entry) => entry.prompt),
        responses: liveOutline.map((entry) => entry.response),
        seqIncreasing: liveOutline.every((entry, index) => index === 0 || entry.seq > liveOutline[index - 1]!.seq),
      },
      cache: {
        documentExists: existsSync(documentPath),
        outlineAfterFirstTurn: outlineOf(cachedAfterFirst.values.turnOutline).length,
        outlineAfterSecondTurn: outlineOf(cachedAfterSecond.values.turnOutline).length,
        cachedKeys: Object.keys(cachedAfterSecond.values).sort(),        coldMatchesLiveOutline: JSON.stringify(coldOutline) === JSON.stringify(liveOutline),
        coldMatchesLiveTitle: cold.values.title === liveSnapshot.values.title,
        staleLifecycleRejected: staleLifecycle === undefined,
      },
      title: {
        title: title.title,
        sourceKind: title.source.kind,
        providerId: title.source.kind === 'provider' ? String(title.source.provider) : '',
        route: titleRoute,
        requestEvents: afterSecond.events.filter((event) => String(event.type) === 'session/title-llm-request').length,
        maxTokens: titleRequest === undefined ? undefined : (titleRequest.data as { maxTokens?: number }).maxTokens,
        systemMentionsTitle:
          titleRequest !== undefined
          && (titleRequest.data as { system?: string }).system?.includes('Create a concise title') === true,
      },
    }
  } finally {
    releaseAdapter()
    await demo.dispose()
    rmSync(home, { recursive: true, force: true })
    // 环境变量恢复成调用前的样子：测试进程里可能还有别的场景要用。
    if (previousChatHome === undefined) delete process.env.DSH_CHAT_HOME
    else process.env.DSH_CHAT_HOME = previousChatHome
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
  }
}
