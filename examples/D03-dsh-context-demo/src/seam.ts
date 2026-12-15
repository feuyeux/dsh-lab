/**
 * seam —— 跨插件共享的夹具与类型增强。
 *
 * makeText 造可控规模的文本：medium 约 2 万字符（超过 pruner 的 8192 字符阈值，
 * 低于 spill 的 12500 token 预算），huge 约 11 万字符（超过 spill 预算）。
 * 词互不相同是刻意的：重复字符会被估算器压得很低，测不出真实压力。
 *
 * 它同时被插件（注册 big_text 工具）与 runner（构造场景数据）使用，
 * 所以放在 seam 里——runner 不直接 import 插件实现。
 *
 * 出题意图：给裁剪与溢写两个场景提供一份规模可控的语料，让「剪」与「写」两条节流
 *   机制有可比较的输入——文本太大测不出阈值，太小测不出压力。
 * 知识点锚点：[K12]（编号见 README「0 知识点清单」）
 */

/** 产出 words 个互不相同的词，空格分隔。 */
// [K12] 可控规模文本夹具：词互不相同（word0 word1 …），重复字符会被估算器压得很低、
// 测不出真实压力——所以 medium 约 2 万字符、huge 约 11 万字符是两个有意义的量级。
export function makeText(words: number): string {
  return Array.from({ length: words }, (_, i) => `word${i}`).join(' ')
}
