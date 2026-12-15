/**
 * 本示例的主入口：与 `node_modules/cordis/bin.js`（cordis CLI）等价的一段引导。
 *
 * 为什么不用 `cordis` 命令：cli 的主入口是 node_modules 里的 bin.js，示例无法安全改写它，
 * 「host module」场景就演示不出来。这里把同一段引导搬进 src/，并**静态** import
 * `./host-marker.ts`——那个文件于是真的落在主入口的静态依赖树里，可被改写、可被观察。
 *
 * 引导顺序与 bin.js 完全一致：Context → Fs → NodeFs → Include(cordis.yml) → Spec.settle()。
 */
import { Context } from 'cordis'
import Fs from '@cordisjs/fs'
import NodeFs from '@cordisjs/fs-node'
import Include from '@cordisjs/include'
import { Spec } from '@cordisjs/spec'
import { hostMarker } from './host-marker.ts'

// 静态 import 必须被真正使用，否则打包器/类型剥离可能把它当纯副作用保留（这里显式读一次）
if (!hostMarker) throw new Error('host marker missing')

const ctx = new Context()

await ctx.use(Fs)
await ctx.use(NodeFs)
const fiber = await ctx.use(Include, {
  path: './cordis.yml',
})
await fiber!.ctx[Spec.hostKey]?.settle?.()
