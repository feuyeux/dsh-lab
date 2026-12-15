/**
 * observers.ts —— 工具面的三个事件观察器：`tools/change`、`tools/execute`、`tools/result`。
 *
 * 0.3.0-rc.2 的事件形状（源码 core/tools/src/events.ts）：
 *   - `tools/change`  —— emit，**回调没有任何实参**；注册、反注册、scoped 可见性变化都会触发。
 *     于是"什么变了"只能由观察者自己对比注册表快照：这里 diff 的是全局可见集合。
 *   - `tools/execute` —— waterfall，包住工具体；拿到可变的 ToolDispatchExecution（可换 signal），
 *     `next()` 返回的是工具体刚结算、post-execute 之前的结果。
 *   - `tools/result`  —— emit，拿到已冻结的 exec 与已冻结的最终结果快照（lossless JSON）。
 *
 * 观察器只读不改：全部通过 ctx.on 注册，返回的 stop() 与数组一起交给调用方。
 *
 * 出题意图：三个事件是学习者最容易「以为有 payload、其实没有」的地方。这里把
 *   「事件给了什么 / 没给什么」固化成可断言的数据结构，S6 / S7 两个场景共用同一份实现。
 * 知识点锚点：[K6] tools/change 没有 payload，观察者自己 diff 快照 ｜
 *   [K7] tools/execute 在 post-execute 之内层、tools/result 在其后且拿到冻结快照
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDispatchExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import { blocksToText } from './tools.ts'

/** 工具面事件的到达顺序标签。 */
export type ToolEventKind = 'change' | 'execute' | 'result'

/** `tools/change` 的一次观察：事件本身没有 payload，差值由观察者算。 */
export interface ChangeObservation {
  readonly kind: 'change'
  /** 回调实参个数；0.3.0-rc.2 恒为 0。 */
  readonly argc: number
  /** 本次回调时刻的全局可见工具名。 */
  readonly visible: readonly string[]
  /** 与上一张快照相比新增的名字。 */
  readonly added: readonly string[]
  /** 与上一张快照相比消失的名字。 */
  readonly removed: readonly string[]
}

/** `tools/execute` 的一次观察：进入 waterfall 时看到的调用，以及 next() 之后的派发结果。 */
export interface DispatchObservation {
  readonly kind: 'execute'
  readonly name: string
  readonly callId: string
  readonly rootCallId: string
  /** exec.arguments 的顶层键（已解析、已冻结）。 */
  readonly argumentKeys: readonly string[]
  readonly arguments: unknown
  readonly argumentsFrozen: boolean
  /** typeof exec.token —— 执行令牌是 symbol，不是字符串。 */
  readonly tokenType: string
  readonly hasAgent: boolean
  /** 进入 waterfall 时 exec 尚未冻结（冻结在 tools/result 之前一次性完成）。 */
  readonly frozenAtEntry: boolean
  readonly signalAbortedAtEntry: boolean
  /** next() 返回后（工具体已结算、post-execute 之前）看到的派发结果。 */
  readonly dispatched: {
    readonly isError: boolean
    readonly blocks: number
    readonly text: string
    readonly frozen: boolean
  }
}

/** `tools/result` 的一次观察：冻结后的 exec 与冻结后的最终结果。 */
export interface ResultObservation {
  readonly kind: 'result'
  readonly name: string
  readonly callId: string
  readonly isError: boolean
  readonly blocks: number
  readonly text: string
  /** 成功时带规范值，失败时没有 value 字段。 */
  readonly hasValue: boolean
  readonly value: unknown
  readonly errorMessage: string | undefined
  /** 结构化错误码；被 pre-execute 拒绝时不带 info，因此是 undefined。 */
  readonly errorCode: string | undefined
  readonly hasMeta: boolean
  readonly execFrozen: boolean
  readonly resultFrozen: boolean
}

/** 一次装好的三面观察。 */
export interface ToolTrace {
  readonly changes: ChangeObservation[]
  readonly dispatches: DispatchObservation[]
  readonly results: ResultObservation[]
  /** 三个事件的到达顺序（'execute' 先于 'result'；被拒绝的调用只有 'result'）。 */
  readonly order: ToolEventKind[]
  stop(): void
}

/**
 * 装上三个观察器。
 * @param ctx - 观察者挂载的 context；回调随返回的 stop() 解除。
 */
// [K6] 装上三个观察器：只读不改，回调随返回的 stop() 解除。
export function traceTools(ctx: Context): ToolTrace {
  const changes: ChangeObservation[] = []
  const dispatches: DispatchObservation[] = []
  const results: ResultObservation[] = []
  const order: ToolEventKind[] = []
  let previousVisible = ctx.tools.getAll().map(schema => schema.name)

  // [K6] tools/change 没有实参：用 rest 参数把"确实一个都没收到"变成可断言的数字，
  // 并自己维护上一张快照算 added / removed 差集。
  const offChange = ctx.on('tools/change', (...args: unknown[]) => {
    const visible = ctx.tools.getAll().map(schema => schema.name)
    changes.push({
      kind: 'change',
      argc: args.length,
      visible,
      added: visible.filter(name => !previousVisible.includes(name)),
      removed: previousVisible.filter(name => !visible.includes(name)),
    })
    previousVisible = visible
    order.push('change')
  })

  // [K7] tools/execute 是 waterfall：入口快照必须在 await next() 之前取——
  // next() 跑完工具体后 exec 会被冻结，事后读到的就不是入口现场了。
  const offExecute = ctx.on('tools/execute', async (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => {
    order.push('execute')
    // 入口快照必须在 await 之前取：next() 会跑完工具体，exec 随后被冻结。
    const entry = {
      name: exec.name,
      callId: String(exec.callId),
      rootCallId: String(exec.rootCallId),
      argumentKeys: exec.arguments !== null && typeof exec.arguments === 'object'
        ? Object.keys(exec.arguments as Record<string, unknown>)
        : [],
      arguments: exec.arguments,
      argumentsFrozen: Object.isFrozen(exec.arguments),
      tokenType: typeof exec.token,
      hasAgent: exec.agent !== undefined,
      frozenAtEntry: Object.isFrozen(exec),
      signalAbortedAtEntry: exec.signal.aborted,
    }
    const dispatched = await next()
    dispatches.push({
      kind: 'execute',
      ...entry,
      dispatched: {
        isError: dispatched.isError,
        blocks: dispatched.content.length,
        text: blocksToText(dispatched.content),
        frozen: Object.isFrozen(dispatched),
      },
    })
    return dispatched
  })

  // [K7] tools/result 是 emit：拿到已冻结的 exec 与已冻结的最终结果快照，
  // 也就是「模型最终看到的那一份」；被拒绝的调用没有 execute、但一定有 result。
  const offResult = ctx.on('tools/result', (exec, result) => {
    const failure = result.isError ? result.error : undefined
    results.push({
      kind: 'result',
      name: exec.name,
      callId: String(exec.callId),
      isError: result.isError,
      blocks: result.content.length,
      text: blocksToText(result.content),
      hasValue: 'value' in result,
      value: 'value' in result ? result.value : undefined,
      errorMessage: failure?.message,
      errorCode: failure?.info?.code,
      hasMeta: result.meta !== undefined,
      execFrozen: Object.isFrozen(exec),
      resultFrozen: Object.isFrozen(result),
    })
    order.push('result')
  })

  return {
    changes,
    dispatches,
    results,
    order,
    stop(): void {
      offChange()
      offExecute()
      offResult()
    },
  }
}
