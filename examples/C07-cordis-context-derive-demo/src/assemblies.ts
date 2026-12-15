/**
 * 同一份插件清单，两条装配路径。
 *
 * - `recipe`：程序化装配（`ctx.use`）用自己的顺序与配置；
 * - `cordis.yml`：loader 装配逐行写同一批模块、同一批配置。
 *
 * 两边只要有一处漂移，`src/index.test.ts` 的「两路径一致」断言就会变红。
 */
import type { Component, Context } from 'cordis'
import GreeterPlugin from './plugins/greeter.ts'
import AuditPlugin from './plugins/audit.ts'
import { apply as ticketPlugin, type TicketConfig } from './plugins/ticket.ts'
import { apply as pipelinePlugin } from './plugins/pipeline.ts'

export interface Row {
  /** 与 cordis.yml 的 id 对齐，仅用于展示 */
  id: string
  plugin: Component
  config?: TicketConfig
}

/** 四种插件形态各一行，顺序与 cordis.yml 相同。 */
export const recipe: Row[] = [
  { id: 'greeter', plugin: GreeterPlugin },
  { id: 'audit', plugin: AuditPlugin },
  { id: 'ticket', plugin: ticketPlugin, config: { start: 0 } },
  { id: 'pipeline', plugin: pipelinePlugin },
]

/** 程序化装配：逐个 `ctx.use`，返回四个 fiber（按装配顺序）。 */
export async function assemble(ctx: Context) {
  const fibers = []
  for (const row of recipe) {
    fibers.push(ctx.registry.use(row.plugin, row.config))
  }
  // registry.use 同步返回 Fiber；等全部 fiber settle 后再拍快照。
  await Promise.all(fibers)
  // 异步子插件的 effect 可能排在下一微任务，给一轮事件循环让它们落定。
  await new Promise(resolve => setTimeout(resolve, 0))
  return fibers
}
