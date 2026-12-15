#!/usr/bin/env node
/**
 * capture-outputs.mjs —— 把示例的双运行时输出落盘到 runtime/out-node.txt / out-bun.txt。
 *
 * README 的「实测」片段要能指到一份权威落点，否则片段与实际输出迟早漂移。
 * 这个脚本跑一遍示例，把 stdout/stderr 归一化后存下来（去掉 pnpm 的脚本横幅、
 * CRLF 统一成 LF），供 README 引用与 `pnpm run check:outputs` 比对。
 *
 * 跨平台：
 *   * pnpm 经 shell 启动（Windows 上是 pnpm.cmd，直接 spawn 会 ENOENT）；
 *   * 输出归一化在 runtime/lib/outputs.mjs，采集与比对共用同一份实现。
 *
 * 用法：
 *   node runtime/capture-outputs.mjs                 # 抓所有可离线跑的示例
 *   node runtime/capture-outputs.mjs C01-… D05-…     # 只抓指定示例
 *
 * @module dsh-lab/runtime/capture-outputs
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXAMPLES_ROOT, listExamples } from './lib/examples.mjs'
import { OUTPUT_SKIP, runScriptOutput } from './lib/outputs.mjs'

/** 需要真实 key 或交互式 stdin 的示例不落盘（它们自带专属留档）。 */
const SKIP = OUTPUT_SKIP

const targets = process.argv.slice(2)
const known = listExamples()
if (targets.length > 0) {
  const unknown = targets.filter((name) => !known.includes(name))
  if (unknown.length > 0) {
    console.error(`✗ 未知示例：${unknown.join('、')}`)
    process.exit(1)
  }
}
const examples = (targets.length > 0 ? known.filter((name) => targets.includes(name)) : known)
  .filter((name) => !SKIP.has(name))

if (examples.length === 0) {
  console.error('✗ 没有可落盘的示例')
  process.exit(1)
}

for (const name of examples) {
  const exampleDir = join(EXAMPLES_ROOT, name)
  const runtimeDir = join(exampleDir, 'runtime')
  if (!existsSync(runtimeDir)) mkdirSync(runtimeDir, { recursive: true })

  const node = runScriptOutput(exampleDir, 'start')
  if (node.code !== 0) {
    console.error(`✗ ${name} start 退出码 ${node.code}，跳过落盘`)
    continue
  }
  writeFileSync(join(runtimeDir, 'out-node.txt'), node.text, 'utf8')

  const bun = runScriptOutput(exampleDir, 'start:bun')
  if (bun.code !== 0) {
    console.error(`✗ ${name} start:bun 退出码 ${bun.code}，只留 Node 落盘`)
    continue
  }
  writeFileSync(join(runtimeDir, 'out-bun.txt'), bun.text, 'utf8')

  const same = node.text === bun.text
  console.log(`✓ ${name} out-node.txt / out-bun.txt（双运行时${same ? '一致' : '有差异，见 diff'}）`)
}
