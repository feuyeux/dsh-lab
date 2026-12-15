/**
 * host module 的标记文件：被 `src/host.ts` **静态** import。
 *
 * 主入口静态依赖树里的模块由 Node 的模块缓存一次性执行，进程内无法重新求值——
 * hmr 把这类模块判定为 `host-module`，reconcile 只报告 skipped，不尝试替换。
 * 本文件只提供一个常量，被改写时不会影响任何组件，正好用来观察这条边界。
 */
export const hostMarker = 'v1'
