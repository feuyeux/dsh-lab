/** 类型增强（seam）：pricing 服务的形状，runner 与插件共用。 */

declare module 'cordis' {
  interface Context {
    pricing: { rate: string }
  }
}

/**
 * 启动期日志缓冲（测量通道）。
 *
 * 三个插件是同时 `apply` 的（loader 并发创建 entry），谁先打印由运行时调度决定——
 * Node 与 Bun 的先后就不一样，同一运行时换台机器也可能翻。留档（runtime/out-*.txt）
 * 要求逐行可比，所以「首次 apply」那一行先存起来，由 runner 按 yml 顺序统一刷出；
 * 热替换之后的 apply（#2、#3）仍当场打印，读者看到的因果顺序不变。
 */
const startupLines = new Map<string, string>()
/** 启动期结束后一律当场打印：HMR 换入的新模块 applies 又从 1 开始，不能再进缓冲。 */
let startupPending = true

/** 打印一次 apply：启动期首次进缓冲（等 runner 刷）、其余当场打印。 */
export function logApply(name: string, count: number, line: string) {
  if (startupPending && count === 1) {
    startupLines.set(name, line)
    return
  }
  console.log(line)
}

/** runner 在 `loader.await()` 之后调用：按固定顺序刷出首次 apply 的行，并结束启动期。 */
export function flushStartup(order: string[]) {
  startupPending = false
  for (const name of order) {
    const line = startupLines.get(name)
    if (line !== undefined) console.log(line)
  }
  startupLines.clear()
}
