/**
 * seam —— 跨插件共享的夹具常量。
 *
 * 脚本化适配器（plugins/telemetry-fixture.ts）与场景入口（telemetry.ts）都要用到
 * 这三个值：放 seam 里，场景入口就不必 import 插件实现。
 *
 * 出题意图：把「脚本化夹具」与「真实模型路径」分开——遥测场景用这里的常量，
 *   真实路径用 .env 里的 provider/model，两条入口互不污染。
 * 知识点锚点：[K12] [K13]（编号见 README「0 知识点清单」）
 */

/** 脚本化适配器注册在哪个 provider 名下。 */
export const PROVIDER = 'lab-otel'

/** 脚本化适配器的模型名。 */
export const MODEL = 'scripted'

/** 夹具里那个确定性工具的名字。 */
export const TOOL_NAME = 'telemetry_mark'
