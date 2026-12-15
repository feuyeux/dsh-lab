/** runner 与 listener 插件共享的命中记录与事件类型（seam）。 */

/** 跨插件传状态用共享模块，不用全局变量。 */
export const hits: string[] = []

declare module 'cordis' {
  interface Events {
    'internal/lab-self-test'(): void   // ⑤ 对照用：internal/ 事件不上报
    'lab/notice'(msg: string): void
    'lab/boom'(): void
    'lab/report'(msg: string): void
    'lab/claim'(msg: string): string | number | null | false | undefined
    'lab/claim-async'(msg: string): Promise<string | null | undefined>
    'lab/wrap'(text: string, next: () => string): string
    'lab/gate'(text: string, next: () => string): string
    'lab/double'(text: string, next: () => string): string
    'lab/ping'(): void
    'lab/quiet'(): void
  }
}
