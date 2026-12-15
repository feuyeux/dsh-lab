/**
 * memory-telemetry —— 最小的 `SessionTelemetryBackend` 实现（cordis 插件形态）。
 *
 * `SessionTelemetryBackend` 是会话遥测的**部署侧接缝**：dsh 只定义捕获契约，
 * 「发到哪、怎么批、丢了怎么办」全归后端。本文件把它做成一个纯内存后端：
 *
 *   - 继承 `SessionTelemetryBackend`（`Service` 子类，服务键 `sessionTelemetry`，
 *     一个 context 只能挂一个实现，重复挂载抛错）；
 *   - 构造函数里组一个 `SessionTelemetryCoordinator`（`capture: 'live'`）：
 *     它订阅 `session/created`、`session/event`、`session/disposed`、`session/flush`
 *     与 `agent/error`，把每条权威会话事件映射成一条 ledger 记录，再经
 *     `session-telemetry/record` waterfall（本示例不挂脱敏规则，原样通过）交给 `emit()`；
 *   - `emit()` 必须是非阻塞入队（它在会话事件热路径上同步执行），这里只是 push；
 *   - `flush()` 是「turn 结束」提示（协调器在 `session/flush` 时调），本示例只计数；
 *   - `shutdown()` 由协调器在 fiber dispose 时等待，本示例只计数并放行。
 *
 * 记录里的 `body` 是事件 `data` 的深拷贝，`sourceEvent.envelope` 不含 `data`——
 * 脱敏规则拿到的唯一载荷副本就是 `body`，所以内存后端存下来的就是「将要外发」的样子。
 *
 * 出题意图：把「会话遥测」这个部署侧接缝的三条契约摆出来——emit 非阻塞入队（热路径）、
 *   flush 是「turn 结束」提示（可丢）、shutdown 必须在进程边界排空（不可丢）。
 * 知识点锚点：[K11] 遥测是部署侧接缝：emit 非阻塞入队 / flush 提示 / shutdown 排空
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  SessionTelemetryBackend,
  SessionTelemetryCoordinator,
} from '@deepseek-ai/dsh-session-telemetry'
import type {
  SessionTelemetryRecord,
  SessionTelemetrySharingStatus,
} from '@deepseek-ai/dsh-session-telemetry'

/** 内存后端：把每条要外发的记录留在数组里。 */
// [K11] 遥测是部署侧接缝，后端只实现三个成员：emit（非阻塞入队）、flush?（turn 结束提示）、
// shutdown（dispose 时被 await，排空队列）。dsh 只定义捕获契约，「发到哪、怎么批」全归后端。
export class MemorySessionTelemetryBackend extends SessionTelemetryBackend {
  /** 需要 `sessions` 服务：live 捕获要扫一遍已在位的会话。 */
  static inject = ['sessions']

  /** 部署侧共享模式：本示例是「全量捕获」，不是仅反馈。 */
  override readonly sharing: SessionTelemetrySharingStatus = 'full'

  /** 已入队的记录（ledger 一条事件一条，ops 是生命周期标记）。 */
  readonly records: SessionTelemetryRecord[] = []
  /** 收到过多少次「turn 结束」flush 提示。 */
  flushHints = 0
  /** 协调器 dispose 时调了几次 shutdown。 */
  shutdowns = 0

  constructor(ctx: Context) {
    super(ctx)
    // 协调器把捕获侧装在本 fiber 上：fiber 销毁 → 监听器回收 + 等 shutdown()。
    new SessionTelemetryCoordinator(ctx, this, { capture: 'live' })
  }

  /** 非阻塞入队：热路径上只做一次 push。 */
  emit(record: SessionTelemetryRecord): void {
    this.records.push(record)
  }

  /** turn 结束提示（即发即忘）。 */
  override flush(): void {
    this.flushHints += 1
  }

  /** 已入队记录不落地，直接放行。 */
  async shutdown(): Promise<void> {
    this.shutdowns += 1
  }
}

export default MemorySessionTelemetryBackend
