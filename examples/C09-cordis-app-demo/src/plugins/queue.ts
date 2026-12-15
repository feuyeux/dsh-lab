import { QueueService } from '../seam.ts'
import type { Task } from '../seam.ts'

/**
 * 队列的真正实现：内存里的一个数组 + 一个自增计数器。
 *
 * 它 provider 一条 seam（`ctx.queue`），并广播两个事实：
 * `queue/enqueued` 与 `queue/finished`。消费方（worker / audit）只订阅事件，
 * 不 import 本文件。
 *
 * 注意**没有用 `#` 私有字段**：Service 实例会被 cordis 的 Proxy 包装，
 * 私有字段在代理上访问不到（`Cannot read private member`）——
 * 想要真私有，用闭包变量或 WeakMap。
 */
export class MemoryQueue extends QueueService {
  /** 自增 id：从 1 开始。 */
  protected counter = 0
  /** 任务表。 */
  protected tasks = new Map<string, Task>()

  constructor(ctx: import('cordis').Context) {
    super(ctx)
    // 插件自己的状态也要可逆：卸载时清空，避免残留被下一个 provider 看见。
    ctx.effect(() => {
      this.counter = 0
      this.tasks.clear()
      return () => {
        this.tasks.clear()
      }
    })
  }

  enqueue(body: string): Task {
    this.counter += 1
    const task: Task = { id: `t${this.counter}`, body, state: 'queued' }
    this.tasks.set(task.id, task)
    // 只广播「发生了什么」，不判断有没有人听。
    this.ctx.emit('queue/enqueued', { task })
    return task
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id)
  }

  list(): Task[] {
    return [...this.tasks.values()]
  }

  /** 供 worker 调用：把任务推进到指定状态并广播完成事件。 */
  settle(task: Task, state: 'done' | 'failed', result: string): void {
    task.state = state
    task.result = result
    this.ctx.emit('queue/finished', { task })
  }
}

/**
 * loader 的插件入口：cordis CLI 读 ESM 导出，`apply(ctx)` 才是它认识的形状。
 * 一个裸类导出（`export class MemoryQueue`）不会被 loader 当作插件实例化——
 * 它需要包在 `apply` 里，构造即注册。
 */
export const provide = ['queue']
export function apply(ctx: import('cordis').Context): void {
  new MemoryQueue(ctx)
}
