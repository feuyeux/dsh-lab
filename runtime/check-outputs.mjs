#!/usr/bin/env node
/**
 * check-outputs.mjs —— 把示例当前输出与 runtime/out-*.txt 逐行比对。
 *
 * 这是「权威落点」的机检：README 的实测片段指向 runtime/out-*.txt，若那份文件
 * 与 `pnpm start` 的实际输出漂移，读者按 README 核对就会对不上。`verify` 只保证
 * 示例能跑通，不看输出内容；本脚本补这一格。
 *
 * 不并进 `pnpm run verify`：它要把每个示例再跑两遍（Node + Bun），耗时与 verify
 * 同量级，放在提交前按需跑更合适。
 *
 * 除「各自与落盘一致」外，还检查同一示例的 Node / Bun 两份输出是否逐行一致；
 * 有意按运行时分支的示例（CONTRIBUTING §3 的例外，如 C06）登记在 RUNTIME_DIVERGENT。
 *
 * 跨平台：
 *   * 用 runtime/lib/outputs.mjs 的同一份归一化（去 pnpm 横幅、CRLF → LF）；
 *   * pnpm 经 shell 启动，Windows 的 pnpm.cmd 也能跑；
 *   * 示例若带平台相关输出，应先在示例内归一（例如 C06 把路径分隔符统一成 `/`），
 *     而不是让检查器按平台猜。
 *
 * 用法：
 *   node runtime/check-outputs.mjs                  # 已安装依赖的示例全查
 *   node runtime/check-outputs.mjs C01-… C06-…      # 只查指定示例
 *
 * 结尾打印 `OUTPUTS_CHECK_OK checks=N` 或 `OUTPUTS_CHECK_FAILED checks=N failed=M`。
 *
 * @module dsh-lab/runtime/check-outputs
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXAMPLES_ROOT, listExamples } from './lib/examples.mjs'
import { OUTPUT_SKIP, normalizeOutput, runScriptOutput } from './lib/outputs.mjs'

const targets = process.argv.slice(2)
const known = listExamples()
if (targets.length > 0) {
  const unknown = targets.filter((name) => !known.includes(name))
  if (unknown.length > 0) {
    console.error(`✗ 未知示例：${unknown.join('、')}`)
    process.exit(1)
  }
}
const names = (targets.length > 0 ? known.filter((name) => targets.includes(name)) : known)
  .filter((name) => !OUTPUT_SKIP.has(name))

/** 定位第一处差异，返回一行可读摘要。 */
function firstDiff(expected, actual) {
  const left = expected.split('\n')
  const right = actual.split('\n')
  const max = Math.max(left.length, right.length)
  for (let index = 0; index < max; index += 1) {
    if (left[index] === right[index]) continue
    return `第 ${index + 1} 行：期望 ${JSON.stringify(left[index] ?? '(文件结束)')}，实际 ${JSON.stringify(right[index] ?? '(输出结束)')}`
  }
  return '内容相同但行尾规范化后不等（不应发生）'
}

const RUNTIMES = [
  { label: 'node', file: 'out-node.txt', script: 'start' },
  { label: 'bun', file: 'out-bun.txt', script: 'start:bun' },
]

/**
 * 有意按运行时分支的示例（见 CONTRIBUTING §3）：只要求各自与自己的落盘一致，
 * 不要求 Node / Bun 两份文本相同；其余示例两份输出必须逐行一致。
 */
const RUNTIME_DIVERGENT = new Set(['C06-cordis-hmr-demo'])

let checked = 0
let failed = 0
let skipped = 0

for (const name of names) {
  const exampleDir = join(EXAMPLES_ROOT, name)
  const runtimeDir = join(exampleDir, 'runtime')
  if (!existsSync(join(exampleDir, 'node_modules'))) {
    console.log(`· ${name} 未安装依赖，跳过（先跑 pnpm run install:all）`)
    skipped += 1
    continue
  }
  const actual = {}
  for (const { label, file, script } of RUNTIMES) {
    const recorded = join(runtimeDir, file)
    if (!existsSync(recorded)) {
      console.log(`· ${name} 没有 ${file}，跳过 ${label}`)
      skipped += 1
      continue
    }
    const expected = normalizeOutput(readFileSync(recorded, 'utf8'))
    const run = runScriptOutput(exampleDir, script)
    checked += 1
    if (run.code !== 0) {
      failed += 1
      console.log(`✗ ${name} ${label}：${script} 退出码 ${run.code}`)
      continue
    }
    actual[label] = run.text
    if (run.text !== expected) {
      failed += 1
      console.log(`✗ ${name} ${label}：与 ${file} 不一致 —— ${firstDiff(expected, run.text)}`)
      continue
    }
    console.log(`✓ ${name} ${label}`)
  }
  // 双运行时一致性：两份落盘都对，但文本不同，说明示例多了一条未声明的运行时分支。
  if (!RUNTIME_DIVERGENT.has(name) && actual.node !== undefined && actual.bun !== undefined && actual.node !== actual.bun) {
    failed += 1
    console.log(`✗ ${name}：Node / Bun 输出不一致 —— ${firstDiff(actual.node, actual.bun)}`)
  }
}

console.log('')
if (checked === 0) {
  console.error(`OUTPUTS_CHECK_FAILED checks=0 skipped=${skipped}（没有可检查的示例：先安装依赖或传入示例名）`)
  process.exitCode = 1
} else if (failed > 0) {
  console.error(`OUTPUTS_CHECK_FAILED checks=${checked} failed=${failed} skipped=${skipped}`)
  console.error('修法：确认示例行为是有意改动后跑 `pnpm run capture:outputs <示例名>` 重新落盘，并同步 README 的实测片段。')
  process.exitCode = 1
} else {
  console.log(`OUTPUTS_CHECK_OK checks=${checked} skipped=${skipped}`)
}
