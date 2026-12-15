/**
 * seam —— runner 与 hello 插件共享的测量通道。
 *
 * hello 插件收到的 config 测量通道：插件 apply 时记录一条，runner 在 S2 读——
 * 「overlay 后写胜出」不写结论在标题里，收到的值从这读出来。
 */
export const helloReceived: { tag?: string; labMark?: string }[] = []
