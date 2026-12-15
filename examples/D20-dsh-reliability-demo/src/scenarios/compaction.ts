/**
 * 场景 3：compaction 三 provider —— 同一套"压缩前后"口径下的策略差异。
 *
 * 三者不是同一件事的三个实现，而是三个层次的策略，所以对照表按"动了什么"排：
 *   - `compaction-tool-result-pruner`：**不动摘要**，只把超预算的 tool-result
 *     文本换成 head+marker+tail（模型无关、可重放），其余节点一字不改；
 *   - `compaction-image-offload`：**不动文本**，把最旧的图片出现位置永久标成
 *     `offloaded`，此后每个请求都按占位文本发送，撤销只能靠新会话；
 *   - `compaction-basic`：**替换整段历史**，用一次 LLM 摘要换掉一段 surface 区间，
 *     落一条 user-role checkpoint（`compaction/summary` + `surfaceOp: replace`）。
 *
 * "压缩前后"统一用 `ctx.tokenMeter.measure(session)` 量：它是重放式折叠，
 * 三个 provider 的差异会直接体现在同一个数字上。
 *
 * 读历史的两个口径都是**未废弃**的：`session/event` 订阅（事件序列）与
 * `session.deriveMessages()`（当前 surface 的派生消息）。0.3.0-rc.2 已把同步读日志的
 * 三个旧入口标成 @deprecated，本示例一个都不用（迁移原因见 README §6）。
 *
 * 出题意图：三个压缩 provider 不是同一件事的三种实现，而是三个层次的策略。
 *   本篇把它们放在**同一套「压缩前后」口径**下对照：token-meter 是重放式折叠，
 *   三个 provider 的差异会直接落到同一个数字上；至于「动了什么」，靠 surface 条目
 *   数与派生消息逐条比对来分辨。
 * 知识点锚点：[K10] [K11] [K12] [K13]（编号见 README「0 知识点清单」）
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-compaction-image-offload/projection'
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type {} from '@deepseek-ai/dsh-token-meter'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { assert, captureSession, createAgent, userMessage } from '../harness.ts'
import { IMAGE_VISUAL_TOKENS } from '../plugins/scripted-adapter.ts'

/** 压缩前后的一组可比数字。 */
export interface CompressionNumbers {
  /** 压缩前 `measure().totalTokens`。 */
  tokensBefore: number
  /** 压缩后 `measure().totalTokens`。 */
  tokensAfter: number
  /** 压缩前 `measure().surfaceTokens`（仅 surface，按路由价）。 */
  surfaceBefore: number
  /** 压缩后 `measure().surfaceTokens`。 */
  surfaceAfter: number
  /** 压缩前 surface 节点条目数。 */
  nodesBefore: number
  /** 压缩后 surface 节点条目数。 */
  nodesAfter: number
  /** 压缩掉的 token 数（tokensBefore - tokensAfter）。 */
  tokensSaved: number
}

/** 一次 `tokenMeter.measure()` 的三个可比值。 */
interface Measurement {
  totalTokens: number
  surfaceTokens: number
  nodes: number
}

export interface PrunerReport extends CompressionNumbers {
  /** `pruneSession()` 报告的替换条数。 */
  prunedEntries: number
  /** 单条 tool-result 的字符数：前 / 后。 */
  charsBefore: number
  charsAfter: number
  /** `pruneSession()` 报告的字符节省总量。 */
  charsRemoved: number
  /** 落地的 `compaction/prune` 影子计价事件条数。 */
  pruneEvents: number
  /** 非 tool-result 的派生消息是否原封不动（角色 + 文本逐条比对）。 */
  otherMessagesUntouched: boolean
  events: SessionEvent[]
}

export interface ImageOffloadReport extends CompressionNumbers {
  /** `image/offload` 事件里被选中的消息节点数。 */
  offloadedTargets: number
  /** 被外置的图片出现位置数。 */
  offloadedOccurrences: number
  /** 被外置那条 user 消息自身的路由价：外置前 / 外置后。 */
  nodeTokensBefore: number
  nodeTokensAfter: number
  /** 同一个节点释放的视觉 token 数（逐点对照，不受新增 assistant 消息干扰）。 */
  visualTokensReleased: number
  /** 收尾后 surface 上的图片是否全部带 `offloaded: true`。 */
  allImagesOffloaded: boolean
  events: SessionEvent[]
}

export interface BasicReport extends CompressionNumbers {
  /** 被替换的 surface 节点数。 */
  shadowedNodes: number
  /** `compaction/summary` 记下的 shadowedTokenCount（固定启发式影子价）。 */
  shadowedTokenCount: number
  /** checkpoint 里落下的摘要文本。 */
  summaryText: string
  /** `compaction/start` / `compaction/summary` / `compaction/end` 三条事件是否成对。 */
  bracket: { start: number; summary: number; end: number }
  /** 替换后的 surface 上是否出现 `compact-checkpoint` 源的 user 消息。 */
  checkpointSource: boolean
  events: SessionEvent[]
}

// [K10] 「压缩前后」统一用 token-meter 量：它是重放式折叠，同一份 surface
// 量两次就能得到可比数字——三个 provider 的差异都落在同一个口径上。
/** 量一次：token 数 + 条目数。 */
function measureOnce(ctx: Context, session: Session): Measurement {
  const measurement = ctx.tokenMeter.measure(session)
  return {
    totalTokens: measurement.totalTokens,
    surfaceTokens: measurement.surfaceTokens,
    nodes: measurement.nodes.length,
  }
}

function numbers(before: Measurement, after: Measurement): CompressionNumbers {
  return {
    tokensBefore: before.totalTokens,
    tokensAfter: after.totalTokens,
    surfaceBefore: before.surfaceTokens,
    surfaceAfter: after.surfaceTokens,
    nodesBefore: before.nodes,
    nodesAfter: after.nodes,
    tokensSaved: before.totalTokens - after.totalTokens,
  }
}

function messageText(message: Message | null): string {
  if (message === null) return ''
  return message.content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** 当前 surface 的可比快照：每条派生消息的角色 + 文本。 */
function messageSignature(session: Session): string[] {
  return session.deriveMessages().map(message => `${message.role}:${messageText(message)}`)
}

function imageRef(name: string): ImageAttachmentRef {
  return {
    attachmentId: AttachmentId(`sha256:${name.padEnd(64, '0')}`),
    mediaType: 'image/png',
    bytes: 4096,
    width: 800,
    height: 600,
    name,
  }
}

/** 一条带两张图（+ 一句文字）的用户消息。 */
function imageMessage(): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [
      { type: 'text', text: '这是两张截图，请一起看。' },
      { type: 'image', attachment: imageRef('chart-a.png') },
      { type: 'image', attachment: imageRef('chart-b.png') },
    ],
    source: { kind: 'user' },
  })
}

// ── 3a：tool-result-pruner ──────────────────────────────────────────────────
// [K11] pruner 是原地替换：surface 条目数不变，除 tool-result 那条外
// 其它派生消息逐条相同（角色 + 文本比对）。
/** 跑一个产出大工具结果的 turn，然后只跑一遍 pruner。 */
export async function runPrunerScenario(ctx: Context): Promise<PrunerReport> {
  const handle = await createAgent(ctx, 'prune', 'prune')
  const session = handle.agent.session
  const { events, off } = captureSession(ctx, handle.agent)
  let before: Measurement
  let after: Measurement
  let report: PrunerReport
  try {
    handle.agent.followup(userMessage('跑一次会产出大日志的工具，然后把结果留着。'))
    await handle.agent.whenIdle()

    const signatureBefore = messageSignature(session)
    before = measureOnce(ctx, session)

    const result = ctx.toolResultPruner.pruneSession(session)

    after = measureOnce(ctx, session)
    const signatureAfter = messageSignature(session)
    const entry = result.pruned[0]
    report = {
      ...numbers(before, after),
      prunedEntries: result.pruned.length,
      charsBefore: entry?.charsBefore ?? 0,
      charsAfter: entry?.charsAfter ?? 0,
      charsRemoved: result.charsRemoved,
      pruneEvents: events.filter(event => event.type === 'compaction/prune').length,
      otherMessagesUntouched: signatureBefore.length === signatureAfter.length
        && signatureBefore.every((signature, index) => signature.startsWith('tool:')
          || signature === signatureAfter[index]),
      events,
    }
  } finally {
    off()
  }
  await handle.dispose()
  return report
}

// ── 3b：image-offload ──────────────────────────────────────────────────────
// [K12] image-offload 的真实触发链是**请求失败**：适配器第一次抛
// IMAGE_OFFLOAD_REQUIRED，backend 匹配后外置最旧的两张图，再重投同一 step。
// 外置不改消息内容，只给图片块标 offloaded: true。
/** 让路由先拒绝一次（IMAGE_OFFLOAD_REQUIRED），由策略外置最旧的两张图后重投。 */
export async function runImageOffloadScenario(ctx: Context): Promise<ImageOffloadReport> {
  const handle = await createAgent(ctx, 'image-offload', 'image-overflow')
  const session = handle.agent.session
  const { events, off } = captureSession(ctx, handle.agent)
  let atFailure: Measurement | undefined
  // 同一个节点的"逐点对照"：外置前 / 外置后各量一次它自己的路由价。
  let imageSeqBefore: number | undefined
  let imageNodeBefore: number | undefined
  // prepend：抢在 image-offload 的监听器之前量一次"外置前"，再交回瀑布。
  const offListener = ctx.on('agent/request-error', ({ agent, signal }, next) => {
    if (agent === handle.agent && atFailure === undefined && !signal.aborted) {
      atFailure = measureOnce(ctx, agent.session)
      const measurement = ctx.tokenMeter.measure(agent.session)
      const lastNode = measurement.nodes.at(-1)
      if (lastNode !== undefined) {
        imageSeqBefore = lastNode.seq
        imageNodeBefore = lastNode.tokens
      }
    }
    return next()
  }, { prepend: true })
  let report: ImageOffloadReport
  try {
    handle.agent.followup(imageMessage())
    await handle.agent.whenIdle()

    const after = measureOnce(ctx, session)
    const offloadEvents = events.filter(event => event.type === 'image/offload')
    const occurrences = offloadEvents.reduce((total, event) => (
      total + event.data.targets.reduce((sum, target) => sum + target.imageIndexes.length, 0)
    ), 0)
    const userMessage = session.deriveMessages().find(message => message.role === 'user')
    const images = userMessage?.content.filter(block => block.type === 'image') ?? []
    const imageNodeAfter = imageSeqBefore === undefined
      ? undefined
      : ctx.tokenMeter.measure(session).nodes.find(candidate => candidate.seq === imageSeqBefore)

    report = {
      ...numbers(atFailure ?? measureOnce(ctx, session), after),
      offloadedTargets: offloadEvents.reduce((total, event) => total + event.data.targets.length, 0),
      offloadedOccurrences: occurrences,
      nodeTokensBefore: imageNodeBefore ?? 0,
      nodeTokensAfter: imageNodeAfter?.tokens ?? 0,
      visualTokensReleased: (imageNodeBefore ?? 0) - (imageNodeAfter?.tokens ?? 0),
      allImagesOffloaded: images.length > 0
        && images.every(block => block.type === 'image' && block.offloaded === true),
      events,
    }
  } finally {
    offListener()
    off()
  }
  await handle.dispose()
  return report
}

// ── 3c：compaction-basic ───────────────────────────────────────────────────
// [K13] basic 替换整段历史：compactNow() 选一段 surface 区间，用一次摘要换掉它，
// 落一条 compact-checkpoint 源的 user 消息——条目数 = before − shadowed + 1。
/** turn 结束后走手动压缩路径（与 `/compact` 同一条 `compactNow()`）。 */
export async function runBasicScenario(ctx: Context): Promise<BasicReport> {
  const handle = await createAgent(ctx, 'compact', 'compact')
  const session = handle.agent.session
  const { events, off } = captureSession(ctx, handle.agent)
  let report: BasicReport
  try {
    handle.agent.followup(userMessage('跑一次产出大日志的工具，然后总结一下。'))
    await handle.agent.whenIdle()

    const before = measureOnce(ctx, session)
    const result = await ctx.compaction.compactNow(handle.agent, new AbortController().signal)
    const after = measureOnce(ctx, session)

    const checkpoint = session.deriveMessages().find(message => message.role === 'user')
    report = {
      ...numbers(before, after),
      shadowedNodes: result?.shadowedSeqs.length ?? 0,
      shadowedTokenCount: result?.shadowedTokenCount ?? 0,
      summaryText: result === null
        ? ''
        : result.summary.map(block => (block.type === 'text' ? block.text : '')).join(''),
      bracket: {
        start: events.filter(event => event.type === 'compaction/start').length,
        summary: events.filter(event => event.type === 'compaction/summary').length,
        end: events.filter(event => event.type === 'compaction/end').length,
      },
      checkpointSource: checkpoint !== undefined && isCompactCheckpointSource(checkpoint.source),
      events,
    }
  } finally {
    off()
  }
  await handle.dispose()
  return report
}

// ── 断言（start 与测试共用）────────────────────────────────────────────────
export function expectPrunerWorked(report: PrunerReport): void {
  assert(report.prunedEntries === 1, `应只修剪 1 条 tool-result，实际 ${report.prunedEntries}`)
  assert(report.charsBefore > 1000, `tool-result 应超过阈值，实际 ${report.charsBefore} 字符`)
  assert(
    report.charsAfter < report.charsBefore / 4,
    `修剪后应远小于原文（head+tail 预算），实际 ${report.charsAfter}/${report.charsBefore}`,
  )
  assert(report.pruneEvents === 1, `每条替换应配一条 compaction/prune，实际 ${report.pruneEvents}`)
  assert(report.otherMessagesUntouched, 'pruner 只能动 tool-result，其它派生消息必须原样')
  assert(report.nodesAfter === report.nodesBefore, 'pruner 是原地替换，surface 条目数不变')
  assert(report.tokensSaved > 0, `修剪应降低 token 数，实际节省 ${report.tokensSaved}`)
}

export function expectImageOffloadWorked(report: ImageOffloadReport): void {
  assert(report.offloadedOccurrences === 2, `应外置 2 个图片出现位置，实际 ${report.offloadedOccurrences}`)
  assert(report.allImagesOffloaded, '收尾后 surface 上的图片都应带 offloaded 标记')
  assert(
    report.nodesAfter === report.nodesBefore + 1,
    `重投成功后应只多一条 assistant 消息，实际 ${report.nodesBefore} → ${report.nodesAfter}`,
  )
  assert(
    report.visualTokensReleased >= IMAGE_VISUAL_TOKENS * 2 - 100,
    `同一节点应释放约 ${IMAGE_VISUAL_TOKENS * 2} 视觉 token，实际 ${report.visualTokensReleased}`,
  )
  assert(report.tokensSaved > 0, `外置应降低 token 数，实际节省 ${report.tokensSaved}`)
}

export function expectBasicWorked(report: BasicReport): void {
  assert(report.shadowedNodes >= 2, `摘要应替换至少 2 个节点，实际 ${report.shadowedNodes}`)
  assert(
    report.bracket.start === 1 && report.bracket.summary === 1 && report.bracket.end === 1,
    `compaction/* 三件套应各 1 条，实际 ${JSON.stringify(report.bracket)}`,
  )
  assert(report.summaryText.includes('Primary Request and Intent'), '摘要文本应落进 compaction/summary')
  assert(report.checkpointSource, '替换节点必须是 compact-checkpoint 源的 user 消息')
  assert(report.tokensSaved > 0, `摘要压缩应降低 token 数，实际节省 ${report.tokensSaved}`)
  assert(
    report.nodesAfter === report.nodesBefore - report.shadowedNodes + 1,
    `替换后条目数应为 before - shadowed + 1，实际 ${report.nodesBefore} → ${report.nodesAfter}`,
  )
}
