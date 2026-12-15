/**
 * session-probe —— session 事件流探针 + 脚本化 turn 驱动，index.ts 的 S7 与测试共用。
 *
 * `repeat-tool-reminder` 的提醒只出现在「真实模型步」里：它按 agent 记账，且
 * `exec.agent` 存在才参与；提醒本身不进工具结果，而是作为一条 `user/message`
 * （source.kind = `repeat-tool-reminder`）落在**下一步的开头**。所以要断言它的
 * 触发与落点，必须同时看两件事：
 *
 *   1. 事件类型序列（`tool/result` / `assistant/message` / `user/message` 的相对位置）；
 *   2. 那条 user/message 的 text 与 source（form/summary）。
 *
 * 这里只订阅 `session/event`，不读同步历史接口——同步读会话历史的三个接口已被上游
 * 标记为废弃，示例不新增调用（`node runtime/check-deprecated.mjs` 会拦这类写法）。
 *
 * 出题意图：给「只有在真实模型步里才会发生」的政策一个可断言的观察点——用脚本化
 *   适配器跑完一个真实 turn，再从 session/event 里读出类型序列与提醒消息，
 *   于是「提醒落在第几个 tool/result 之后」也能离线断言。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K11] 提醒只加不改 ｜ [K12] 重复链按规范化参数记账 ｜ [K13] 证据链完全离线
 */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { blocksToText } from './tools.ts'
import { PROVIDER } from './seam.ts'

// repeat-tool-reminder 在自己的包里给 MessageSourceMap 声明了这个 kind；示例这边
// 也声明一次，才能在不 cast 的前提下读 source.form / source.summary。
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'repeat-tool-reminder': { kind: 'repeat-tool-reminder' } & ContextFormed
  }
}

/** session 事件流的观察点：只记类型序列、工具结果文本、提醒消息与 turn 收尾原因。 */
export interface SessionProbe {
  /** 事件类型按落盘顺序（下标与 reminders[].index 对齐）。 */
  types: string[]
  /** 每个 tool/result 的模型可见文本。 */
  toolResults: string[]
  /** 提醒消息：在类型序列里的下标 + 文本 + source.summary。 */
  reminders: { index: number; text: string; summary: string | undefined }[]
  /** turn 的收尾原因（`completed` / `error` / …）。 */
  turnEndReason: string | undefined
}

/**
 * 订阅一个 agent 的 session 事件。
 * @param ctx - 已 boot 的上下文。
 * @param agentId - 只观察这个 agent/session 的事件。
 * @returns 随事件增长的可变探针。
 */
export function probeSession(ctx: Context, agentId: string): SessionProbe {
  const probe: SessionProbe = { types: [], toolResults: [], reminders: [], turnEndReason: undefined }
  ctx.on('session/event', (session, event) => {
    if (String(session.id) !== agentId) return
    probe.types.push(event.type)
    if (event.type === 'turn/end') probe.turnEndReason = event.data.reason.kind
    if (event.type === 'tool/result') probe.toolResults.push(blocksToText(event.data.message.content))
    if (event.type === 'user/message' && event.data.source.kind === 'repeat-tool-reminder') {
      // [K11] 提醒只加不改：它是一条 user/message（source.kind =
      // repeat-tool-reminder、form=notice），不是 tool/result 的替换品——
      // 所以探针按 source.kind 把它摘出来单独断言。
      const source = event.data.source
      probe.reminders.push({
        index: probe.types.length - 1,
        text: blocksToText(event.data.content),
        summary: source.form === 'notice' ? source.summary : undefined,
      })
    }
  })
  return probe
}

/**
 * 用一个脚本化适配器路由跑完一个真实 turn（agent-loop 开 turn/step、执行工具、消费 inbox）。
 * @param ctx - 已 boot 的上下文。
 * @param model - 适配器路由里的剧本名（`repeat` / `switch`）。
 * @param sessionId - 固定会话 id：输出可复现，重复跑不换 id（与 S3 同一口径）。
 * @returns 这个 agent 的 session 事件探针。
 */
export async function runScriptedTurn(ctx: Context, model: string, sessionId: string): Promise<SessionProbe> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(sessionId),
    meta: { cwd: process.cwd() },
    // 模型路由走 agentOptions（meta 只接受 { cwd }）。
    agentOptions: { provider: PROVIDER, model },
  })
  try {
    const probe = probeSession(ctx, String(handle.agent.id))
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '按脚本调用工具' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    return probe
  } finally {
    await handle.dispose()
  }
}
