/**
 * scripted.ts —— 场景专用的脚本化 LlmAdapter（离线，不需要任何 key）。
 *
 * LlmAdapter 是 dsh 的 provider 缝：只要实现 `stream()` 就能成为一条模型路由。
 * 这里注册的路由 `scenario-scripted` **不在** `cordis.patch.yml` 里——它由场景
 * 入口在进程内临时注册（`ctx.llm.registerAdapter()`），场景结束就回收。这样
 * `pnpm run info` 的路由清单与工具目录保持原样，离线场景也不碰真实网关。
 *
 * 三类请求靠 `options.purpose` / `options.model` 分流：
 *   * `purpose === 'session-title'`：标题辅助调用，回一行标题；
 *   * `model === 'scenario-main'`：两轮普通对话，回固定文本；
 *   * `model === 'scenario-plan'`：第 1 步普通回答，第 2 步产出
 *     `exit_plan_mode` 工具调用（计划模式场景的入口），之后回批准后的文本。
 *
 * 每次请求都记进 `requests`：场景要观察"模型实际收到了什么"（例如 plan-mode
 * 的 `plan:policy` 提示段是否随状态进出请求），这是只读观察，不改写请求。
 *
 * 出题意图：演示「模型路由是缝」——实现 stream() 就能当一条路由；并顺手展示
 *   怎么在不改写请求的前提下**观察**模型真正收到了什么（plan:policy 提示段）。
 * 知识点锚点：[K17] 模型路由是缝 ｜ [K18] 观察而不改写请求
 *
 * @module dsh-chat-demo/scenarios/scripted
 */
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/** 场景注册的模型路由名（与装配清单里的真实路由互不相干）。 */
export const SCRIPTED_PROVIDER = 'scenario-scripted'

/** 普通对话轮使用的 model id；步数按 model 单独计数。 */
export const MAIN_MODEL = 'scenario-main'

/** 计划模式场景使用的 model id：第 2 步产出 exit_plan_mode 调用。 */
export const PLAN_MODEL = 'scenario-plan'

/** 标题 provider 应当接受的标题（脚本化的"模型输出"）。 */
export const TITLE_TEXT = '脚本化标题：五包场景'

/** 第 1 条回答：turnOutline 的 response 预览应当等于它。 */
export const FIRST_ANSWER = '脚本化回答：第一条已收到。'

/** 第 2 条回答（第二个 turn）。 */
export const SECOND_ANSWER = '脚本化回答：第二条也收到。'

/** 计划获批后的回答（同一 turn 的后续 step）。 */
export const APPROVED_ANSWER = '计划已批准，开始执行。'

/** plan-mode 提示段的稳定开头：用它判断"这段提示是否进了请求"。 */
export const PLAN_POLICY_MARKER = 'You are in plan mode'

/** 一次被脚本化适配器观察到的请求（只保留场景要断言的字段）。 */
export interface ScriptedRequest {
  /** 请求的 model id。 */
  readonly model: string
  /** `session-title` 等辅助用途；普通对话为 undefined。 */
  readonly purpose: string | undefined
  /** 请求（system 或消息体）里是否带 plan-mode 的提示段。 */
  readonly carriesPlanPolicy: boolean
  /** 请求里声明的工具名（工具更新模式下可能为空）。 */
  readonly toolNames: readonly string[]
}

// [K18] 观察而不改写请求：每次请求只**记**下模型、用途、工具名，以及请求里
// 有没有 plan:policy 提示段——场景据此断言"提示段随状态进出请求"。
/** 判断一次请求里是否出现 plan-mode 的 `plan:policy` 提示段。 */
function carriesPlanPolicy(options: GenerateOptions): boolean {
  if ((options.system ?? '').includes(PLAN_POLICY_MARKER)) return true
  return JSON.stringify(options.messages).includes(PLAN_POLICY_MARKER)
}

/** 产出一段完整文本（block-start → delta → block-end → usage → finish）。 */
function* textChunks(text: string, inputTokens: number, outputTokens: number): Generator<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens, outputTokens } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** 产出一个 `exit_plan_mode` 工具调用（计划必须是 `#` 开头的 markdown）。 */
function* exitPlanModeChunks(): Generator<StreamChunk> {
  const callId = ToolCallId('scenario-exit-plan-mode')
  const args = JSON.stringify({
    plan: '# 计划：只读探索\n\n1. 读装配清单\n2. 汇报五包场景',
  })
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: callId, name: 'exit_plan_mode', argumentsDelta: args }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'exit_plan_mode', arguments: args } }
  yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 40 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

// [K17] 模型路由是缝：实现 stream() 就能成为一条路由。分流靠 options.purpose
  // 与 options.model 两个维度——标题辅助调用走 purpose，普通对话与计划模式
  // 各有自己的 model id，步数按 model 单独计数。
/** 场景用的脚本化适配器：行为完全由 model id + 步数决定，无随机、无 I/O。 */
export class ScriptedLlmAdapter extends LlmAdapter {
  /** 每个 model 的对话步数（标题调用不计入）。 */
  private readonly steps = new Map<string, number>()

  /** 按到达顺序记录的请求，供场景断言"模型看到了什么"。 */
  readonly requests: ScriptedRequest[] = []

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: '脚本化（离线场景）' }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push({
      model: options.model,
      purpose: options.purpose,
      carriesPlanPolicy: carriesPlanPolicy(options),
      toolNames: (options.tools ?? []).map((tool) => tool.name),
    })

    if (options.purpose === 'session-title') {
      yield* textChunks(TITLE_TEXT, 24, 9)
      return
    }

    const step = (this.steps.get(options.model) ?? 0) + 1
    this.steps.set(options.model, step)

    if (options.model === PLAN_MODEL && step === 2) {
      yield* exitPlanModeChunks()
      return
    }
    if (options.model === PLAN_MODEL) {
      yield* textChunks(step === 1 ? FIRST_ANSWER : APPROVED_ANSWER, 1000, 12)
      return
    }
    yield* textChunks(step === 1 ? FIRST_ANSWER : SECOND_ANSWER, 1000, 12)
  }
}
