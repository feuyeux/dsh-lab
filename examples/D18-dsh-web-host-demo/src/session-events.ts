/**
 * 自造的会话事件源：本示例不接 agent-loop，只按固定脚本逐条吐出「会话事件」，
 * 用来证明 `host-webserver` 的 SSE 座位（handler 自己持有 response 生命周期）。
 *
 * 事件形状刻意贴近 dsh 的 session 事件（有 seq、sessionId、type），但**不是**
 * 官方 `SessionEventMap` 的任何一种——它是本示例自造的，见 README「本篇不覆盖」。
 *
 * 出题意图：SSE 的回收要两端都成立——客户端 abort 让 response 关闭，
 *   退订之后最后一个订阅者离开就让定时器停表，「订阅者归零」才是真回收的证据。
 * 知识点锚点：[K5] SSE 必须挂在 handler 上，回收点在 res.on('close') 与订阅归零
 */

/** 一条自造会话事件。 */
export interface SessionEvent {
  /** 全源单调递增序号，SSE 的 `id:` 用它。 */
  readonly seq: number
  /** 事件所属会话，本示例只有一个。 */
  readonly sessionId: string
  /** 事件类型。 */
  readonly type: 'session/created' | 'assistant/delta' | 'turn/end'
  /** 毫秒时间戳（`Date.now()`）。 */
  readonly at: number
  /** 人可读负载。 */
  readonly text: string
}

/** 事件源可选参数。 */
export interface SessionEventSourceOptions {
  /** 会话 id。 */
  readonly sessionId?: string
  /** 两条事件之间的间隔毫秒数。 */
  readonly intervalMs?: number
}

interface ScriptStep {
  readonly type: SessionEvent['type']
  readonly text: string
}

/** 脚本化事件序列：4 条，够 SSE 客户端读到 ≥2 条后主动 abort。 */
const SCRIPT: readonly ScriptStep[] = [
  { type: 'session/created', text: '会话已创建（脚本第 1 条）' },
  { type: 'assistant/delta', text: '第一段流式增量（脚本第 2 条）' },
  { type: 'assistant/delta', text: '第二段流式增量（脚本第 3 条）' },
  { type: 'turn/end', text: 'turn 结束（脚本第 4 条）' },
]

/**
 * 进程内会话事件源：按 `intervalMs` 逐条广播脚本事件，脚本发完自动停表。
 * 第一个订阅者到达时启动，最后一个订阅者离开时停表——没有订阅者就不占定时器。
 */
export class SessionEventSource {
  private readonly listeners = new Set<(event: SessionEvent) => void>()
  private readonly sessionId: string
  private readonly intervalMs: number
  private timer: NodeJS.Timeout | undefined
  private cursor = 0
  private seq = 0
  private disposed = false

  /**
   * @param options - 会话 id 与事件间隔。
   */
  constructor(options: SessionEventSourceOptions = {}) {
    this.sessionId = options.sessionId ?? 'd18-session'
    this.intervalMs = options.intervalMs ?? 5
  }

  /** 当前订阅者数量（测试用来断言 SSE 断开后订阅被回收）。 */
  get subscriberCount(): number {
    return this.listeners.size
  }

  /**
   * 订阅事件流。
   * @param listener - 每条事件调用一次。
   * @returns 退订函数；重复调用是幂等的。
   */
  subscribe(listener: (event: SessionEvent) => void): () => void {
    if (this.disposed) throw new Error('session-events: source is disposed')
    // [K5] SSE 回收的另一半：第一个订阅者到达才起表，最后一个退订就停表——
    // 没有订阅者就不占定时器。退订函数幂等，重复调用不会误删别的监听器。
    this.listeners.add(listener)
    this.start()
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.stop()
    }
  }

  /** 停表并断开全部订阅者（由所属 effect 回收）。 */
  dispose(): void {
    this.disposed = true
    this.listeners.clear()
    this.stop()
  }

  private start(): void {
    if (this.timer !== undefined || this.cursor >= SCRIPT.length) return
    this.timer = setInterval(() => { this.pump() }, this.intervalMs)
  }

  private stop(): void {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  private pump(): void {
    const step = SCRIPT[this.cursor]
    if (step === undefined) {
      this.stop()
      return
    }
    this.cursor += 1
    this.seq += 1
    const event: SessionEvent = {
      seq: this.seq,
      sessionId: this.sessionId,
      type: step.type,
      at: Date.now(),
      text: step.text,
    }
    for (const listener of [...this.listeners]) listener(event)
    if (this.cursor >= SCRIPT.length) this.stop()
  }
}
