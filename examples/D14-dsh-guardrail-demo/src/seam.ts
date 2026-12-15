/**
 * seam —— 跨插件共享的测量通道与脚本化夹具常量。
 *
 * 测量通道是「插件写、runner 读」的现场记录；脚本化常量是适配器与场景共用的取值。
 * 两者都被插件与 runner 同时需要，所以放在 seam 里——runner 不直接 import 插件实现。
 *
 * 出题意图：把「证据从哪来」这件事显式化——插件写、runner 读，两边都只认这份
 *   共享通道，所以「日志先于函数体」「被拦的调用函数体从未执行」才有可断言的落点。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K13] 证据链完全离线
 */

/* ------------------------------------------------------------ 测量通道 --- */

/** runner 的 stdout 包装器把护栏日志行推进这里。 */
export const guardrailLines: string[] = []

/** 真正执行过的工具函数体（按顺序）。 */
export const bodyOrder: string[] = []

// [K13] 证据链完全离线：bodyOrder 与 bodySawGuardrail 是「插件写、runner 读」的
// 共享通道——探针工具在函数体第一行查现场，场景代码据此断言顺序。
/** 每个工具函数体开始时，护栏日志是否已在场。 */
export const bodySawGuardrail: Record<string, boolean> = {}

/** 两个预算探针共用的函数体时长；唯一的变量是声明的 `timeoutMs`。 */
export const BUDGET_BODY_MS = 60

/** 预算探针的执行证据：函数体实际跑了多久、有没有被 `exec.signal` 提前打断。 */
export const budgetEvidence: Record<string, { bodyMs: number; sawAbort: boolean }> = {}

/* -------------------------------------------------- 脚本化适配器常量 --- */

/** 脚本化适配器注册在哪个 provider 名下。 */
export const PROVIDER = 'guardrail-lab'

/** 重复链用的模型名。 */
export const REPEAT_MODEL = 'repeat'

/** 换模型用的模型名。 */
export const SWITCH_MODEL = 'switch'

/** 重复链的调用参数。 */
export const REPEAT_ARGS: Record<string, unknown> = { text: 'same call', maxTokens: 4096 }

/**
 * 重复链的规范化键：按 key 排序后 stringify——与守卫内部的 canonicalize() 同形。
 * detailed 提醒里引用的就是这一串，所以它只能是"排序后"的样子。
 */
export const REPEAT_CANONICAL_ARGUMENTS = JSON.stringify(
  Object.fromEntries(Object.entries(REPEAT_ARGS).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))),
)
