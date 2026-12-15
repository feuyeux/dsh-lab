/**
 * 行为快照：只从公开的 ctx 面读取，装配路径无关。
 *
 * 快照里既有返回值（greeting / ticket），也有副作用记录（journal）。
 *
 * 为什么要规范化 journal：loader 对多行的 import / apply 是并发调度的，
 * 与行号无关（rc.14 在 Node 与 Bun 上就可能把 ticket 与 pipeline 的先后调换）。
 * 装配顺序不是 cordis 的契约，所以快照把 mount/effect 这类**生命周期行排序**后比较；
 * 事件监听者（heard/echo/count）仍按真实派发顺序保留——它们由行序决定，是契约。
 */
import type { Context } from 'cordis'

export interface Snapshot {
  /** `greeter.greet()` 的返回值 */
  greeting: string
  /** 规范化后的顺序记录：生命周期行排序 + 事件行按派发顺序 */
  journal: string[]
  /** accessor 读到的票号 */
  ticket: number
}

const LIFECYCLE = /^(mount|effect):/

export function snapshot(ctx: Context): Snapshot {
  const greeter = ctx.get('greeter')
  if (!greeter) throw new Error('greeter 未就位：先装配 greeter 插件')
  // greet 会同步 emit，监听者随即往 journal 追加 heard/echo/count
  const greeting = greeter.greet('cordis')
  const lifecycle = greeter.journal.filter(line => LIFECYCLE.test(line)).sort()
  const events = greeter.journal.filter(line => !LIFECYCLE.test(line))
  return {
    greeting,
    journal: [...lifecycle, ...events],
    ticket: ctx.ticket,
  }
}
