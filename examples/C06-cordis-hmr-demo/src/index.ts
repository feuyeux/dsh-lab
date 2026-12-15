/**
 * C06 · HMR 原位替换：改插件代码，进程不重启、Fiber 身份（uid）不变、写坏自动兜底。
 *
 * 一个故事贯穿四个场景（在线修改 pricing.ts 的折扣）：
 *   ① 基线：pricing（9折）、checkout（#1）、heartbeat（#1）就绪，记下 pricing 的 Fiber uid。
 *   ② 原位替换：把 pricing.ts 改成 8折 并热替换 → uid 不变，checkout 自动刷新成 #2，heartbeat 仍 #1。
 *   ③ 写坏兜底：把 pricing.ts 写成坏导出 → 先校验后动手，拒绝替换，线上仍稳跑 8折；修成 7折 后恢复。
 *   ④ 静态边界：修改被 src/host.ts 静态 import 的 host-marker.ts → 标记 skipped（host-module），需重启生效。
 */
import type { Context, Fiber } from 'cordis'
import { Spec } from '@cordisjs/spec'
import type { Include } from '@cordisjs/include'
import type {} from '@cordisjs/hmr'
import { flushStartup } from './seam.ts'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { rmSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'runner'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, { timeoutMs = 5000, intervalMs = 5, what = '' } = {}) {
  const t0 = Date.now()
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${what}`)
    await sleep(intervalMs)
  }
}

/**
 * 错误信息里的路径统一成正斜杠。
 *
 * loader 的报错会带上模块路径：Windows 是 `src\plugins\pricing.ts`，POSIX 是
 * `src/plugins/pricing.ts`。留档输出（runtime/out-*.txt）要求跨平台逐字一致，
 * 所以在打印前把分隔符归一，而不是让检查脚本去猜平台。
 */
function posixPath(text: string) {
  return text.replaceAll('\\', '/')
}

const isBun = !!(process.versions as Record<string, string | undefined>).bun
const pricingUrl = new URL('./plugins/pricing.ts', import.meta.url)
const pricingFile = fileURLToPath(pricingUrl)
const markerUrl = new URL('./host-marker.ts', import.meta.url)
const markerFile = fileURLToPath(markerUrl)
const revUrl = (n: number) => new URL(`./plugins/.pricing-r${n}.ts`, import.meta.url)

/** 示例目录里的相对路径：跨平台统一成正斜杠，留档才能逐字一致。 */
const exampleRoot = fileURLToPath(new URL('../', import.meta.url))
const relPath = (url: URL) => posixPath(relative(exampleRoot, fileURLToPath(url)))

/** 读磁盘上的真实内容；文件还不存在时返回 undefined（Bun 分支写的是新路径）。 */
async function readIfExists(url: URL) {
  try {
    return await readFile(fileURLToPath(url), 'utf8')
  } catch {
    return undefined
  }
}

function splitLines(content: string) {
  const text = content.replace(/\n$/, '')
  return text === '' ? [] : text.split('\n')
}

interface LineChange {
  sign: '-' | '+'
  /** 该行在对应版本里的行号（改动前 / 改动后各自从 1 数）。 */
  number: number
  line: string
}

/** 行级 diff：只列有变化的行。文件都只有十来行，朴素 LCS 足够。 */
function diffLines(before: string[], after: string[]): LineChange[] {
  const rows = before.length
  const cols = after.length
  const table: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0))
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let col = cols - 1; col >= 0; col -= 1) {
      table[row][col] = before[row] === after[col]
        ? table[row + 1][col + 1] + 1
        : Math.max(table[row + 1][col], table[row][col + 1])
    }
  }
  const changes: LineChange[] = []
  let row = 0
  let col = 0
  while (row < rows && col < cols) {
    if (before[row] === after[col]) {
      row += 1
      col += 1
      continue
    }
    if (table[row + 1][col] >= table[row][col + 1]) {
      changes.push({ sign: '-', number: row + 1, line: before[row] })
      row += 1
    } else {
      changes.push({ sign: '+', number: col + 1, line: after[col] })
      col += 1
    }
  }
  while (row < rows) {
    changes.push({ sign: '-', number: row + 1, line: before[row] })
    row += 1
  }
  while (col < cols) {
    changes.push({ sign: '+', number: col + 1, line: after[col] })
    col += 1
  }
  return changes
}

/**
 * 把一次文件改写的「改动前 / 改动后」打出来。
 *
 * 内容一律从磁盘读回来（不是我们打算写的字符串），读者看到的就是文件真实的样子；
 * 只列有变化的行——整份文件打两遍会把真正要看的 HMR 证据淹掉。
 */
function printDiff(tag: string, label: string, before: string | undefined, after: string | undefined) {
  const beforeLines = before === undefined ? [] : splitLines(before)
  const afterLines = after === undefined ? [] : splitLines(after)
  const changes = diffLines(beforeLines, afterLines)
  if (changes.length === 0) return
  const width = Math.max(2, String(beforeLines.length).length, String(afterLines.length).length)
  const from = before === undefined ? '新文件' : `${beforeLines.length} 行`
  const to = after === undefined ? '已删除' : `${afterLines.length} 行`
  console.log(`   ${tag} ${label}（${from} → ${to}，只列有变化的行）：`)
  for (const change of changes) {
    // 空行不留尾随空格：留档要能逐字比对，也不想让 diff 工具抱怨
    const text = change.line === '' ? '' : ` ${change.line}`
    console.log(`   ${change.sign} ${String(change.number).padStart(width)} │${text}`)
  }
}

const origPricing = await readFile(pricingFile, 'utf8')
const origMarker = await readFile(markerFile, 'utf8')

// 崩溃兜底：无论是正常结束、抛错还是 Ctrl-C，都把临时改动还原干净
process.on('exit', () => {
  try {
    writeFileSync(pricingFile, origPricing)
    writeFileSync(markerFile, origMarker)
    for (const n of [2, 3, 4]) rmSync(revUrl(n), { force: true })
  } catch { /* ignore */ }
})
process.on('SIGINT', () => process.exit(130))

function row(ctx: Context, id: string): Spec {
  const host = ctx[Spec.hostKey] as Include | undefined
  const spec = host?.resolve(id)
  if (!spec) throw new Error(`cordis.yml 里没有 id=${id} 的行`)
  return spec
}

/** Spec 的 innerFiber 是私有字段；HMR 场景要观察它的 uid 是否保持。 */
const innerOf = (spec: Spec): Fiber | undefined => (spec as any)._innerFiber

export function apply(ctx: Context) {
  void run(ctx)
}

async function run(ctx: Context) {
  const host = ctx[Spec.hostKey] as Include
  await host.settle()
  // 三个插件是并发 apply 的，谁先打印由调度决定：首次 apply 的行由这里按 yml 顺序统一刷出
  flushStartup(['pricing', 'checkout', 'heartbeat'])
  let currentPricing = await import(pricingUrl.href)
  const pricingFiber = innerOf(row(ctx, 'pricing'))!
  const baseUid = pricingFiber.uid

  console.log(`C06 · HMR 原位替换（${isBun ? 'Bun · registry.replace 缝' : 'Node · @cordisjs/hmr 事务'}）\n`)
  console.log(`① 基线：pricing uid = ${baseUid}，当前折扣 = ${ctx.get('pricing')!.rate}\n`)

  try {
    if (!isBun) {
      const hmrRow = row(ctx, 'hmr')
      await hmrRow.update({ ...hmrRow.config, disabled: false })
      await host.settle()
    }
    const hmr = isBun ? undefined : ctx.get('std:hmr')!

    const swap = async (rev: number, content: string): Promise<{ ok: boolean; uidSame: boolean; reason?: string }> => {
      // Node 改写插件原文件；Bun 只能写一个新路径再 replace（无法失效 Node 的模块缓存）
      const target = hmr ? pricingUrl : revUrl(rev)
      const before = await readIfExists(target)
      await writeFile(fileURLToPath(target), content)
      printDiff('改动前后', relPath(target), before, await readIfExists(target))
      if (hmr) {
        const res = await hmr.reconcile(() => [pricingFile])
        if (res.aborted.length > 0) {
          const reason = String(res.aborted[0]?.error).split('\n')[0]
          return { ok: false, uidSame: false, reason: posixPath(reason) }
        }
        return { ok: true, uidSame: res.settled.some((f) => f.uid === baseUid) }
      }
      const nextMod = await import(revUrl(rev).href)
      if (typeof nextMod.apply !== 'function') {
        return { ok: false, uidSame: false, reason: '导出校验失败：apply 不是函数' }
      }
      const replaced = ctx.registry.replace(currentPricing, nextMod)
      currentPricing = nextMod
      return { ok: true, uidSame: replaced.some((f) => f.uid === baseUid) }
    }

    // ── 场景②：改代码热替换 ────────────────────────────────────────
    console.log('② 把 pricing.ts 从「9折」改成「8折」并热替换：')
    const r2 = await swap(2, origPricing.replaceAll('9折', '8折'))
    await waitFor(() => ctx.get('pricing')?.rate === '8折', { what: 'pricing.rate = 8折' })
    console.log(`   替换成功：uid 不变 = ${r2.uidSame}，当前折扣 = ${ctx.get('pricing')!.rate}（checkout 已自动刷新，heartbeat 保持 #1）\n`)

    // ── 场景③：写坏导出 → 拒绝替换，旧服务兜底 ─────────────────────
    console.log('③ 把 pricing.ts 写成坏导出（apply = 42）再试：')
    const r3 = await swap(3, "export const rate = '坏版本'\nexport const apply = 42\n")
    console.log(`   替换拦截：ok=${r3.ok}，当前折扣仍 = ${ctx.get('pricing')!.rate}（旧组件稳跑）`)
    console.log(`   原因：${r3.reason}`)

    console.log('   修好为「7折」后再次热替换：')
    const r4 = await swap(4, origPricing.replaceAll('9折', '7折'))
    await waitFor(() => ctx.get('pricing')?.rate === '7折', { what: 'pricing.rate = 7折' })
    console.log(`   恢复成功：uid 不变 = ${r4.uidSame}，当前折扣 = ${ctx.get('pricing')!.rate}\n`)

    // ── 场景④：静态主入口边界 ──────────────────────────────────────
    console.log('④ 静态主入口依赖边界（src/host.ts 静态 import 的 host-marker.ts）：')
    if (hmr) {
      // 同一 URL 命中 Node 模块缓存，拿到的就是主入口启动时求值的那一份
      const { hostMarker } = await import(new URL('./host-marker.ts', import.meta.url).href)
      console.log(`   改动前：进程内 hostMarker = ${hostMarker}（主入口静态 import，启动时求值一次）`)
      const beforeMarker = await readIfExists(markerUrl)
      await writeFile(markerFile, origMarker.replace("'v1'", "'v2'"))
      printDiff('改动前后', relPath(markerUrl), beforeMarker, await readIfExists(markerUrl))
      const r5 = await hmr.reconcile(() => [markerFile])
      await writeFile(markerFile, origMarker)
      printDiff('还原前后', relPath(markerUrl), origMarker.replace("'v1'", "'v2'"), await readIfExists(markerUrl))
      const reasons = r5.skipped.map((s) => `${s.reason}(${s.urls.length}个模块)`).join('、')
      console.log(`   skipped = ${reasons}，settled = ${r5.settled.length}，当前折扣仍 = ${ctx.get('pricing')!.rate}`)
      console.log(`   改动后：磁盘文件一度写成 v2，进程内 hostMarker 仍 = ${hostMarker}（静态模块无法重新求值，重启才生效）\n`)
    } else {
      console.log('   skipped = host-module 属于 Node 模块缓存层边界；Bun 侧演示 core registry.replace 缝\n')
    }
  } finally {
    if (!isBun) {
      const pricingNow = await readIfExists(pricingUrl)
      await writeFile(pricingFile, origPricing)
      printDiff('还原前后', relPath(pricingUrl), pricingNow, await readIfExists(pricingUrl))
      await writeFile(markerFile, origMarker)
    }
    await Promise.all([2, 3, 4].map((n) => rm(revUrl(n), { force: true })))
  }

  console.log('演示结束（插件文件已恢复原状）')
  process.exit(0)
}
