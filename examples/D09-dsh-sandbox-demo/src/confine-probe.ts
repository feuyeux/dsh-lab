/**
 * confine-probe.ts —— 给 `ctx.sandbox.confine()` 套一层记录器，让「沙箱真的被调用」
 * 出现在运行日志里，而不是只看到它的**结果**。
 *
 * 为什么需要它：`confine()` 在产品里是**纯函数式**的——它不 spawn 进程、不打日志，
 * 只把命令 argv 算成一段被 runner 包壳的 argv（各 runner 带自己的 profile 参数与 `--` 分隔符）
 * 返回。所以默认运行时「看不到 confine 被调用」是正常的：真正的执行发生在
 * `subprocess-local.spawn` 里。想亲眼确认每次 shell 执行都经过沙箱，最直接的办法是在
 * 测试缝上包一层——工具层每次都从 `ctx.sandbox.confine()` 取被包壳的 argv，包住它就能
 * 记录每一次真实调用。
 *
 * 这是一条只读、无副作用的观察缝：原方法照常执行，探针只旁路记录入参/出参。
 *
 * @module dsh-sandbox-demo/confine-probe
 *
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K14] confine() 是每次执行都过的缝：包住它即可观察到"命令被包成什么、用哪个模式"
 */
import type { Context } from '@deepseek-ai/cordis'
import { isSandboxedArgv } from './platform.ts'

/** `confine()` 的形状（与 sandbox 服务一致的最小结构）。 */
interface Confiner {
  confine(
    argv: readonly string[],
    policy: { mode: string; workspaceRoot: string },
    signal?: AbortSignal,
  ): Promise<{ argv: string[]; enforcement: string }>
}

/** 一次被观测到的 `confine()` 调用。 */
export interface ConfineCall {
  /** 入参：被包壳前的原始命令 argv。 */
  readonly input: readonly string[]
  /** 入参：这次执行解析出的沙箱模式。 */
  readonly mode: string
  /** 出参：包壳后的 argv[0]（应指向 runner，而非原始命令）。 */
  readonly first: string
  /** 出参：包壳后的 argv 是否真的经过 runner（而不是裸执行）。 */
  readonly sandboxed: boolean
  /** 出参：执法完整度（full / partial）。 */
  readonly enforcement: string
}

/** 探针句柄：可随时读出累积的调用记录。 */
export interface ConfineProbe {
  /** 到目前为止截获的全部 confine 调用（按发生顺序）。 */
  calls: ConfineCall[]
}

/**
 * 在 `ctx.sandbox.confine` 上装一个记录器。
 *
 * 被包壳的是同一对象实例上 `confine` 的引用：工具层（pwsh/bash/terminal-bash 执行器）
 * 每次执行都走 `this.ctx.sandbox.confine(...)`，因此这里能截获**每一条真实命令**的包装。
 *
 * @param ctx - 已装配 `sandbox` 服务的上下文。
 * @returns 探针句柄（`calls` 随调用增长）。
 */
// [K14] confine() 是每条命令执行都过的缝：它不 spawn、不打日志，只算包壳后的 argv；
// 包住它就能观察到「哪条命令、在哪个模式下、被包成了什么」。
export function installConfineProbe(ctx: Context): ConfineProbe {
  const probe: ConfineProbe = { calls: [] }
  const confiner = ctx.get('sandbox' as never) as unknown as Confiner
  const original = confiner.confine.bind(confiner)
  confiner.confine = async (argv, policy, signal) => {
    const confined = await original(argv, policy, signal)
    probe.calls.push({
      input: [...argv],
      mode: policy.mode,
      first: confined.argv[0] ?? '',
      sandboxed: isSandboxedArgv(confined.argv),
      enforcement: confined.enforcement,
    })
    return confined
  }
  return probe
}
