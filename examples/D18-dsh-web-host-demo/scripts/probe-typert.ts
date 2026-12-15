/**
 * probe-typert.ts —— 生成链路的**可行性探针**（build 期脚本，不参与运行时）。
 *
 * 它做三件事，按顺序打印：
 *   1. 发现：`WorkspaceTypertGenerator.discover()` 看得见 `packages/echo-remote`；
 *   2. 分析：`@typert service echoRemote` 标签被识别（services 有值），
 *      但 `@Remote` 方法**一条都没进 invocations**；
 *   3. 生成：`generateContributors()` 在导出校验处抛 `TypertAnalysisError`。
 *
 * 第 3 步失败不是本示例写错了，而是生成器对「协议包身份」的要求：
 * `analyzer.ts` 的 `isTypeMetaSymbol()` 只在 `@deepseek-ai/dsh-typert-protocol`
 * 这个包**自身是本工作区 `<root>/packages/**` 里的注册包**时才认 `Remote` /
 * `TypertRemoteService` 符号。本仓示例是独立安装域，protocol 在 node_modules 里，
 * 因此这条边在本仓关不上。跑法：`pnpm run probe:typert`。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TypertAnalysisError,
  WorkspaceAnalyzer,
  WorkspaceTypertGenerator,
  findWorkspaceRoot,
} from '@deepseek-ai/dsh-typert-generator'
import { TYPERT } from '@d18/echo-remote/typert'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PACKAGE = '@d18/echo-remote'

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

// ── 1：发现 ──────────────────────────────────────────────────────────────────
const root = findWorkspaceRoot(ROOT)
console.log(`[probe] workspace root: ${root === resolve(ROOT) ? 'examples/D18-dsh-web-host-demo' : root}（tsconfig.host.json + packages/ 两件都在）`)
const discovered = new WorkspaceAnalyzer({ root }).discoverPackages()
for (const candidate of discovered) {
  console.log(`[probe] discovered ${candidate.package} faces=${candidate.faces.join(',')} root=${candidate.root}`)
}

// ── 2：分析 ──────────────────────────────────────────────────────────────────
const workspace = new WorkspaceAnalyzer({ root, packages: discovered.map(candidate => candidate.package) }).analyze()
for (const face of workspace.faces) {
  for (const packageModel of face.packages) {
    console.log(`[probe] face=${face.face} package=${packageModel.name}`)
    console.log(`[probe]   services=[${packageModel.services.map(service => service.key).join(',')}]`)
    console.log(`[probe]   invocations=[${packageModel.invocations.map(invocation => invocation.id).join(',')}]`)
  }
}

const manifest = JSON.parse(readFileSync(new URL('../packages/echo-remote/package.json', import.meta.url), 'utf8')) as {
  exports?: Record<string, unknown>
}
console.log(`[probe] manifest exports 声明了 ./typert=${String(manifest.exports?.['./typert'] !== undefined)} ./remote=${String(manifest.exports?.['./remote'] !== undefined)}`)

// ── 3：生成（预期在这里失败）─────────────────────────────────────────────────
try {
  const artifacts = new WorkspaceTypertGenerator(ROOT).generateContributors(['host'])
  for (const artifact of artifacts) {
    console.log(`[probe] generated face=${artifact.face} package=${artifact.package} remote=${String(artifact.remote !== undefined)}`)
  }
  console.log('TYPERT_PROBE_GENERATED')
} catch (error) {
  if (!(error instanceof TypertAnalysisError)) throw error
  console.log(`[probe] generation blocked: ${error.message}`)
  console.log('[probe] 上游位置：packages/typert/generator/src/analyzer.ts → isTypeMetaSymbol()')
  console.log('[probe]              （要求 @deepseek-ai/dsh-typert-protocol 是本工作区 packages/** 的注册包）')
  console.log('[probe] 上游位置：packages/typert/generator/src/workspace.ts → validateExport()')
  console.log('[probe] 结论：本仓关闭生成段，改用 createTypertRemoteInfo() 手写同一份事实')
}

// ── 4：手写段的等价物（这才是本示例真正在用的东西）──────────────────────────
console.log(`[probe] hand-written artifact package=${TYPERT.package} face=${TYPERT.face}`)
for (const descriptor of TYPERT.invocations) {
  const wires = descriptor.parameters.map(parameter => `${parameter.wire}:${parameter.codec.mode}`).join(',')
  console.log(`[probe]   descriptor id=${descriptor.id} service=${descriptor.service} wires=[${wires}] result=${descriptor.result.mode}`)
}
console.log('TYPERT_PROBE_BLOCKED_AT_GENERATION')
