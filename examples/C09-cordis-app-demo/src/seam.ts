import { Service } from 'cordis'
import type { Context } from 'cordis'
// 这一行把可选包的类型增强带进来：`ctx.timer` 的 `timeout/interval` 是通过包的
// `declare module 'cordis'` 提供的。不 import 它，类型检查就报「Property 'timeout'
// does not exist on type 'Context'」。
import type {} from '@cordisjs/timer'

/**
 * 本示例的词汇表：只定义「有什么」，不定义「怎么做」。
 *
 * 实现放 plugins/ 下，消费方（worker、audit）只依赖这里的类型与事件名，
 * 两边不互相 import——这正是 C01 篇讲的 seam。
 */

/** 一次任务的状态。 */
export type TaskState = 'queued' | 'running' | 'done' | 'failed'

/** 队列里的一条任务。 */
export interface Task {
  id: string
  body: string
  state: TaskState
  /** 完成时的结果；失败时是错误摘要。 */
  result?: string
}

/** 任务入队时广播的事实。 */
export interface TaskEnqueued {
  task: Task
}

/** 任务跑完时广播的事实（无论成功失败）。 */
export interface TaskFinished {
  task: Task
}

declare module 'cordis' {
  interface Context {
    /** 任务队列服务：入队、查询、状态变更。 */
    queue: QueueService
  }
  interface Events {
    /** 有一条任务入队。 */
    'queue/enqueued'(this: Context, event: TaskEnqueued): void
    /** 一条任务跑完（done 或 failed）。 */
    'queue/finished'(this: Context, event: TaskFinished): void
  }
}

/**
 * 队列服务：唯一的实现方。
 *
 * 构造即注册（`super(ctx, 'queue')`），消费方写 `export const inject = ['queue']`
 * 就能拿到它——不需要 import 本文件。
 */
export abstract class QueueService extends Service {
  constructor(ctx: Context) {
    // 第二个参数就是服务名：两侧必须逐字一致，改名即破坏性变更。
    super(ctx, 'queue')
  }

  /** 入队一条任务，返回这条任务。 */
  abstract enqueue(body: string): Task

  /** 按 id 取任务；没有则 undefined。 */
  abstract get(id: string): Task | undefined

  /** 当前全部任务（快照）。 */
  abstract list(): Task[]

  /**
   * 把一条任务推进到终态并广播完成事件。
   *
   * 它在契约里而不是实现里：worker 要调用它，就不能靠类型断言绕过接口。
   */
  abstract settle(task: Task, state: 'done' | 'failed', result: string): void
}
