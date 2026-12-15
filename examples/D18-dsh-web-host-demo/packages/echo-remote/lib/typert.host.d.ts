/* 手写声明，不是生成物。上游生成物的同款是：
 * `export declare const TYPERT: unknown`（让贡献包不依赖运行时 registry）。
 * 本示例把 registry 当依赖装着，于是直接给贡献对象一个真实类型，读起来更直白。
 */
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry/types'

export declare const TYPERT: TypertContribution
export default TYPERT
