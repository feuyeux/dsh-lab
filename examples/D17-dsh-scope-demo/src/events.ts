/**
 * lab/ping 事件面 —— 演示 `scopeTarget()` 的「向上放行」路由。
 *
 * 三件事在这里说清：
 *   1. 载体（carrier）只带路由信息，`this` 类型是 `Scoped<LabSubject>`；
 *      真正的 subject 走事件参数——载体本身读不到 `label`。
 *   2. 派发写成 `ctx.emit(carrier, 'lab/ping', …)`：cordis 拿 `carrier[Context.filter]`
 *      过滤监听器，`scopeTarget()` 造的 filter 会与底座自己的 filter 求与。
 *   3. 监听器按自己注册时的 context 打 tag：打在父 scope 上的能收到子 scope 的事件，
 *      打在子 scope 上的收不到父/兄弟的。
 *
 * 出题意图：事件路由是 scope 的第二条规则，与注册视图方向相反。载体（carrier）就是
 *   这条规则的接口面：它只带路由状态，subject 只能走参数——把「谁被路由到」与
 *   「事件说了什么」拆成两件事，学习者才看得懂 filter 为什么按 `hook.ctx` 过滤。
 * 知识点锚点：[K2] [K9]（编号见 README「0 知识点清单」）
 *
 * @module dsh-lab/d17/events
 */

import type { Context } from '@deepseek-ai/cordis'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { ScopeKey, Scoped } from '@deepseek-ai/dsh-scope'

/** 事件真正描述的对象。它只经参数传递，绝不挂在载体上。 */
export interface LabSubject {
  readonly label: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * 一次带 scope 路由的派发：`this` 必须是 `scopeTarget()` 造出来的载体，
     * 用裸 subject 派发是编译错误。派发模式是 emit（同步、无返回值）。
     * @param subject - 事件真正描述的对象，监听器从参数里读它。
     * @param route - 这次派发来自哪个 scope 视角（仅用于打印证据）。
     */
    'lab/ping'(this: Scoped<LabSubject>, subject: LabSubject, route: string): void
  }
}

/** 事件名字面的单一来源，测试与场景共用。 */
export const PING = 'lab/ping' as const

/**
 * 为一次派发造载体。
 * @param base - subject，或带自己 `Context.filter` 的服务；它的过滤条件会被保留。
 * @param scope - 这次派发的目标 scope；`undefined` 表示无 scope 的路由。
 * @returns 只能读路由状态、读不到 subject 属性的载体。
 */
// [K2] 事件路由只向上放行：scopeTarget() 造的 filter 从派发 key 沿 scopeParents
// 向上找打 tag 的监听器——祖先与本人命中，子与平级出局；没打 tag 的永远在场。
export function pingTarget(base: LabSubject, scope: ScopeKey | undefined): Scoped<LabSubject> {
  return scopeTarget(base, scope)
}

/** 一条命中记录：谁听到了、听到的是哪次派发。 */
export interface PingHit {
  /** 监听器注册时的标签（untagged / parent / child / sibling / global）。 */
  readonly listener: string
  /** 派发方的 route 参数。 */
  readonly route: string
  /** 监听器从**参数**里读到的 subject 标签。 */
  readonly subject: string
}

/**
 * 在 `ctx` 上挂一个把命中记进 `hits` 的监听器。
 * @param ctx - 监听器注册所在的上下文；它决定监听器的 scope tag。
 * @param label - 命中记录里的监听器名。
 * @param hits - 命中收集器（调用方持有，测试与场景共用）。
 * @returns 注销这个监听器的 disposer。
 */
// [K9] 派发必须由载体当 thisArg，subject 只能走参数：载体是带 Symbol 过滤函数的
// 普通对象，运行时读不到 subject 的属性——所以监听器从参数里读 subject.label。
export function listen(ctx: Context, label: string, hits: PingHit[]): () => boolean {
  return ctx.on(PING, (subject, route) => {
    hits.push({ listener: label, route, subject: subject.label })
  })
}
