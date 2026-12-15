/**
 * seam —— 本示例的观测点（测量通道集中地）：工具插件写、场景断言读。
 *
 * 为什么要一个模块级对象：`hang_tool` 与 `big_output` 由 cordis 插件形态注册
 * （`./src/plugins/reliability-tools.ts` 是 YAML 里的一行），场景代码不能持有
 * 工具实例，只能读它留下的现场。教学工程里这是"最便宜的单一归属"：
 * 写入方只有本示例的工具插件，读取方只有场景与测试。
 *
 * 出题意图：给「插件写的现场、场景读的断言」一条明确归属的通道——否则场景要么去
 *   摸插件内部状态（不可重放），要么让插件反向调用场景（绕了一圈）。
 * 知识点锚点：[K6]（编号见 README「0 知识点清单」）
 */
export interface ReliabilityProbe {
  /** hang_tool 被调用的次数。 */
  hangCalls: number
  /** hang_tool 的 execute 是否观察到 `exec.signal.aborted`。 */
  hangAborted: boolean
  /** 从 execute 进入到观察到 abort 的毫秒数（未观察到时为 -1）。 */
  hangAbortAfterMs: number
  /** hang_tool 声明的超时预算（与 defineTool.timeoutMs 同源，用于断言"策略用的是哪个值"）。 */
  hangTimeoutMs: number
  /** big_output 最近一次产出的字符数。 */
  lastBigOutputChars: number
}

// [K6] 观测点集中在一处：写入方只有本示例的工具插件，读取方只有场景与测试。
// 场景因此不必去摸插件内部状态（不可重放），断言才有意义。
export const probe: ReliabilityProbe = {
  hangCalls: 0,
  hangAborted: false,
  hangAbortAfterMs: -1,
  hangTimeoutMs: -1,
  lastBigOutputChars: 0,
}

/** 同一进程里重复跑场景（测试与 start 各跑一次）前重置现场。 */
export function resetProbe(): void {
  probe.hangCalls = 0
  probe.hangAborted = false
  probe.hangAbortAfterMs = -1
  probe.hangTimeoutMs = -1
  probe.lastBigOutputChars = 0
}
