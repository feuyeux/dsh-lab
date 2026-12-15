/**
 * trajectory.ts —— 把会话事件流渲染成可读的 trajectory（纯文本版）。
 *
 * 数据来源是官方 ctx.sessionQuery 的精确读面：readSession() 做一次完整 replay
 * 校验，读出来的事件序列就是真正被信任的那一份。渲染分三层：
 *   1. 概览 —— id、标题、事件数、turn 数、工具调用、token 用量；
 *   2. turn 大纲 —— foldTurns() 把事件流折叠成每个 turn 的编号/起止/步数/提示词；
 *   3. 逐事件明细与模型可见历史（可选）。
 *
 * 折叠逻辑里有三个只有跑过真实 turn 才看得见的坑（旧教材实测踩过）：
 *   - 消息体有两种形状：user/assistant 事件负载在 data 本身，tool/result 在 data.message；
 *   - user/message 不全是人说的话：runtime-context 等注入块要按 source.kind 过滤；
 *   - turn/end 的 reason 是结构化对象 { kind }，不是字符串。
 *
 * 出题意图：把会话事件流折叠成可读的 trajectory——让学习者看清「事件流 → turn 大纲」
 *   这一步是纯函数（所以能逐项断言对账），而「日志里有什么」与「模型收到什么」
 *   是同一份事实的两种投影。
 * 知识点锚点：[K3] [K4] [K5] [K6] [K7] [K8] [K9] [K10] [K12]（编号见 README「0 知识点清单」）
 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query-sqlite'

/** 一个 turn 的折叠结果。 */
export interface Turn {
  readonly number: number
  readonly startSeq: number
  readonly endSeq: number | undefined
  readonly reason: string | undefined
  readonly prompt: string
  readonly steps: number
  readonly toolCalls: number
  readonly inputTokens: number
  readonly outputTokens: number
}

/** 取 content（block 数组或字符串）里的纯文本。 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block: { type?: string; text?: string }) => (block?.type === 'text' ? (block.text ?? '') : ''))
    .filter(Boolean)
    .join(' ')
}

/** 两种消息形状都认：data 本身（user/assistant）或 data.message（tool/result）。 */
// [K4] 消息体有两种形状：user/message 与 assistant/message 的负载在 data 本身，
// tool/result 的负载在 data.message（它记录的是一条 tool 消息）——messageOf 两种都认。
function messageOf(data: Record<string, unknown>): { content?: unknown; isError?: boolean } | undefined {
  const direct = data as { content?: unknown; role?: string; isError?: boolean }
  if (direct.role !== undefined && direct.content !== undefined) return direct
  return data.message as { content?: unknown; isError?: boolean } | undefined
}

/** 只保留人真正说的话：source.kind 缺席或为 'user' 才算人类消息。 */
// [K5] user/message 不全是人话：runtime-context 等注入块也是 user/message，
// 按 source.kind === 'user'（或缺席）过滤，否则大纲提示词会被注入块污染。
function isHumanMessage(data: Record<string, unknown>): boolean {
  const source = data.source as { kind?: string } | undefined
  return source?.kind === undefined || source.kind === 'user'
}

/** turn/end 的 reason 是 { kind: 'completed' } 这样的对象。 */
// [K6] turn/end 的 reason 是结构化对象 { kind }，不是字符串——直接 String(reason)
// 会印出 [object Object]，reasonOf 取它的 kind。
function reasonOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && 'kind' in value) {
    return String((value as { kind: unknown }).kind)
  }
  return String(value)
}

/** assistant 内容摘要：纯 tool-call 的消息不能渲染成空行，要标出调了什么。 */
// [K7] 纯 tool-call 的 assistant 消息：只取 text 会渲染成空行，
// describeAssistantContent 把工具名标成「→ word_count」。
function describeAssistantContent(content: unknown): string {
  const text = textOf(content)
  if (!Array.isArray(content)) return text
  const calls = content
    .filter((block: { type?: string }) => block?.type === 'tool-call')
    .map((block: { name?: string }) => block.name ?? '?')
  if (calls.length === 0) return text
  const callText = `→ ${calls.join(', ')}`
  return text === '' ? callText : `${text} ${callText}`
}

/** 截断到一行。 */
function oneLine(text: string, limit = 100): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : flat.slice(0, limit - 1) + '…'
}

/** 把事件序列折叠成 turn 列表。 */
// [K3] foldTurns 是纯函数：输入事件序列、输出 turn 列表，不碰 ctx、不做 I/O——
// 所以 turn 数、步数、工具数、token 合计都能直接断言对账。
export function foldTurns(events: readonly SessionEvent[]): Turn[] {
  const turns: Turn[] = []
  let current: { number: number; startSeq: number; prompt: string; steps: number; toolCalls: number; inputTokens: number; outputTokens: number } | undefined
  let endSeq: number | undefined
  let reason: string | undefined
  const close = () => {
    if (current === undefined) return
    turns.push({ ...current, endSeq, reason })
    current = undefined
    endSeq = undefined
    reason = undefined
  }
  for (const event of events) {
    const data = (event as { data?: Record<string, unknown> }).data ?? {}
    switch (event.type) {
      case 'turn/start':
        close()
        current = { number: Number(data.turn), startSeq: event.seq, prompt: '', steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 }
        break
      case 'user/message':
        // 只取 turn 里第一条人类消息，否则后续插话会盖掉开头那句。
        if (current !== undefined && current.prompt === '' && isHumanMessage(data)) {
          current.prompt = textOf(messageOf(data)?.content)
        }
        break
      case 'step/start':
        if (current !== undefined) current.steps += 1
        break
      case 'tool/call':
        if (current !== undefined) current.toolCalls += 1
        break
      case 'assistant/message': {
        // [K8] usage 挂在 assistant/message 事件上（不是独立的 usage 事件）：
        // 折叠器从 data.usage 累加，脚本适配器的 usage chunk 是它的唯一来源。
        const usage = (data as { usage?: { inputTokens?: number; outputTokens?: number } }).usage
        if (current !== undefined && usage !== undefined) {
          current.inputTokens += usage.inputTokens ?? 0
          current.outputTokens += usage.outputTokens ?? 0
        }
        break
      }
      case 'turn/end':
        endSeq = event.seq
        reason = reasonOf(data.reason)
        close()
        break
      default:
        break
    }
  }
  close()
  return turns
}

/** 把一个事件渲染成一行摘要；返回 undefined 表示不展示。 */
// [K10] seq 有空洞是过滤而非缺失：request/header、assistant/attempt 等记账事件
// describeEvent 返回 undefined——渲染过滤不等于日志缺失，原始事件一条不少。
function describeEvent(event: SessionEvent): string | undefined {
  const data = (event as { data?: Record<string, unknown> }).data ?? {}
  switch (event.type) {
    case 'turn/start':
      return `turn ${String(data.turn)} 开始`
    case 'turn/end':
      return `turn ${String(data.turn)} 结束 (${reasonOf(data.reason)})`
    case 'step/start':
      return `step ${String(data.step)} 开始`
    case 'step/end':
      return `step ${String(data.step)} 结束`
    case 'user/message': {
      const text = textOf(messageOf(data)?.content)
      if (!isHumanMessage(data)) return `context  ${oneLine(text, 70)}`
      return `user      ${oneLine(text, 90)}`
    }
    case 'assistant/message':
      return `assistant ${oneLine(describeAssistantContent(messageOf(data)?.content), 90)}`
    case 'tool/call':
      return `tool      ${String(data.name)} ${oneLine(String(data.arguments ?? ''), 70)}`
    case 'tool/result': {
      const message = messageOf(data)
      return `${message?.isError === true ? 'result✗' : 'result'}   ${oneLine(textOf(message?.content), 80)}`
    }
    default:
      // request/header、assistant/attempt、投影记录等默认不展开。
      return undefined
  }
}

/** 打印一条会话的 trajectory（概览 + turn 大纲 + 明细 + 可选模型可见历史）。 */
// [K9] 数据来源只有 ctx.sessionQuery 精确读面：readSession() 做一次完整 replay 校验，
// readTitle / readSurface 同理——渲染器不解析 JSONL 文件。
export async function renderTrajectory(
  ctx: Context,
  sessionId: string,
  options: { surface?: boolean; events?: boolean } = {},
): Promise<void> {
  const id = SessionId(sessionId)
  const snapshot = await ctx.sessionQuery.readSession(id)
  const events = snapshot.events
  const turns = foldTurns(events)
  const title = await ctx.sessionQuery.readTitle(id).catch(() => undefined)
  const inputTokens = turns.reduce((sum, turn) => sum + turn.inputTokens, 0)
  const outputTokens = turns.reduce((sum, turn) => sum + turn.outputTokens, 0)
  const toolCalls = turns.reduce((sum, turn) => sum + turn.toolCalls, 0)

  console.log(`\ntrajectory ${snapshot.session.id}`)
  if (title?.title !== undefined && title.title !== '') console.log(`  标题      ${title.title}`)
  console.log(`  事件      ${events.length} 条`)
  console.log(`  turn      ${turns.length} 个`)
  console.log(`  工具调用  ${toolCalls} 次`)
  console.log(`  token     ${inputTokens} in / ${outputTokens} out`)

  if (turns.length > 0) {
    console.log('\nturn 大纲')
    console.log('  #   seq        步  工具  结局        提示词')
    for (const turn of turns) {
      console.log(
        `  ${String(turn.number).padStart(2)}  ` +
        `${String(turn.startSeq).padStart(4)}→${String(turn.endSeq ?? '-').padEnd(4)}  ` +
        `${String(turn.steps).padStart(2)}  ${String(turn.toolCalls).padStart(4)}  ` +
        `${String(turn.reason ?? '-').padEnd(10)}  ${oneLine(turn.prompt, 60)}`,
      )
    }
  }

  if (options.events !== false) {
    console.log('\n事件明细')
    for (const event of events) {
      const detail = describeEvent(event)
      if (detail !== undefined) console.log(`  ${String(event.seq).padStart(4)}  ${detail}`)
    }
  }

  // [K12] 三种投影同源不同用：明细给运维、大纲给人、可见历史给模型——readSurface 给的
  // 是「模型实际收到的那份」，与事件明细的差别正是「日志里有什么」与「模型收到什么」。
  //
  // 「模型可见历史」这个词拆成三层看，别当成三份数据：
  //   日志(log)  —— append-only 事件流，唯一事实来源，含全部记账事件；
  //   可见历史(surface) —— 日志按 surfaceOp 折叠后的模型可见消息序列，只有四类事件能进：
  //                    system/message、user/message、assistant/message、tool/result；
  //   渲染视图(view) —— 把可见历史逐节点打印出来；本函数就是这一步，不产生新数据。
  // 两个容易混的点：
  //   * 可见历史 ≠ 过滤后的日志：replace 事件会顶替被遮蔽区间的位置，节点按 model-history
  //     顺序排列，seq 不一定单调；被遮蔽的事件在视图里根本不出现。
  //   * 可见历史 ≠ 聊天记录：被 replace 的原始消息仍在日志里，人回看要看到它们，所以上游另给
  //     isAppendSurfaceEvent() 作 transcript 的素材；可见历史只服务「下一次请求」。
  // 本示例里 25 条事件折成 7 个可见历史节点：tool/call 不是可见历史节点，它的信息以 tool-call
  // 内容块嵌在 assistant/message 里，所以视图把这一步显示成「→ word_count」。
  if (options.surface === true) {
    console.log('\n模型可见历史（readSurface）')
    const surface = await ctx.sessionQuery.readSurface(id)
    for (const event of surface.events) {
      const data = ((event as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>
      console.log(`  ${String(event.type).padEnd(18)} ${oneLine(describeAssistantContent(messageOf(data)?.content), 100)}`)
    }
  }
}