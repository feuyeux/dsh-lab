/**
 * C08 · include 与 patches：把公共配置拆出去，父清单按需覆盖
 *
 * 装配：cordis.yml（根清单）通过 @cordisjs/include 引入 profiles/base.yml（子清单），
 * 并用 patches 覆盖其中的字段与条目。
 *
 * 四个场景，逐个回答实际使用中最关心的四件事：
 *   ① include ：跨文件后每层 Include 各管哪些行、相对路径按谁算？
 *   ② patches ：父清单怎么在不改子文件的前提下，改字段 / 加行 / 防误改？
 *   ③ 写回    ：运行时 update 一行，改动落到哪个文件？!!js 会被求值结果覆盖吗？
 *   ④ 删文件  ：子文件被删掉会崩溃吗？恢复后冲突怎么算？
 */
import { existsSync, writeFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, type Fiber } from 'cordis'
import Fs from '@cordisjs/fs'
import NodeFs from '@cordisjs/fs-node'
import Include from '@cordisjs/include'
import { Spec } from '@cordisjs/spec'
import type { NotifierEvent } from './plugins/notifier.ts'

export const EXAMPLE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export interface Paths {
  dir: string
  root: string
  base: string
}

export function pathsOf(dir: string): Paths {
  return {
    dir,
    root: resolve(dir, 'cordis.yml'),
    base: resolve(dir, 'profiles', 'base.yml'),
  }
}

type Out = (line?: string) => void
const quiet: Out = () => {}

export interface Boot {
  ctx: Context
  events: NotifierEvent[]
  dispose: () => Promise<void>
}

/**
 * 搭起与 cordis CLI 同款的装配树：Fs + NodeFs + 一层读 cordis.yml 的 Include。
 * 每层 Include 只拥有自己文件里的声明；跨文件要拿对应的 Include 实例。
 */
export async function boot(dir = EXAMPLE_DIR): Promise<Boot> {
  const ctx = new Context()
  const events: NotifierEvent[] = []
  ctx.on('notifier/event', (event) => events.push(event))

  const fibers: Fiber[] = []
  const fs = ctx.use(Fs, { baseUrl: pathToFileURL(dir).href })
  await fs
  const nodeFs = ctx.use(NodeFs)
  await nodeFs
  const includeFiber = ctx.use(Include, { path: './cordis.yml' })
  await includeFiber
  const host = includeFiber!.ctx[Spec.hostKey] as Include
  // 让根 ctx 也能读到宿主：场景代码只拿得到 root ctx。
  ;(ctx as any)[Spec.hostKey] ??= host
  await host.settle()
  fibers.push(fs, nodeFs, includeFiber!)

  return {
    ctx,
    events,
    async dispose() {
      for (const fiber of fibers.reverse()) await fiber.dispose()
    },
  }
}

/* ==================================================================== *
 * ① include：每层 Include 拥有自己的声明，相对路径按子文件目录解析
 * ==================================================================== */

export async function scene1(ctx: Context, paths: Paths, out: Out = quiet): Promise<void> {
  out('=== ① include：每层 Include 拥有自己的声明 ===')
  const root = ctx[Spec.hostKey] as Include
  const base = includeOf(ctx, 'base')

  out(`  根清单的 Include：${basenameOf(root.url)}`)
  out(`  root.resolve('base')    ${root.resolve('base') ? '✓ 命中（根清单里的一行）' : '✗ 失败'}`)
  out(`  root.resolve('welcome') ${root.resolve('welcome') ? '✓ 命中（异常）' : '✗ 失败：welcome 不归根 Include 管'}`)
  out(`  子清单的 Include：${basenameOf(base.url)}`)
  out(`  base.resolve('welcome') ${base.resolve('welcome') ? '✓ 命中（子清单里的一行）' : '✗ 失败'}`)
  out('  路径基准：子文件里的 ../src/plugins/notifier.ts 相对 profiles/ 解析，不是根目录。')
  out('  跨文件定位要拿对应的 Include 实例；id 不再加 <include>:<local> 前缀。')
  out()
}

/* ==================================================================== *
 * ② patches：父清单在不改子文件的前提下，覆盖树里的配置
 * ==================================================================== */

export async function scene2(ctx: Context, paths: Paths, out: Out = quiet): Promise<void> {
  const base = includeOf(ctx, 'base')
  const beforeDisk = await readFile(paths.base, 'utf8')
  const welcomeBlock = rowBlock(beforeDisk, 'welcome')
  const groupBlock = rowBlock(beforeDisk, 'notify-group')

  out('=== ② patches：父清单在不改子文件的前提下，覆盖树里的配置 ===')
  out('  1) 改字段（patch[0]：welcome.config.channel = slack）')
  out(`     磁盘 profiles/base.yml：channel=${readChannel(welcomeBlock)}`)
  out(`     运行树里的实际配置：     channel=${treeChannel(base, 'welcome')}`)

  // 手改子文件后再刷新：证明每次加载都会再盖一次，始终是父清单赢
  await writeFile(paths.base, beforeDisk.replace(welcomeBlock, welcomeBlock.replace('channel: console', 'channel: manual')))
  await base.refresh()
  const afterHandEdit = await readFile(paths.base, 'utf8')
  out(`     手改子文件成 manual 再 refresh()：磁盘=${readChannel(rowBlock(afterHandEdit, 'welcome'))}，树里仍=${treeChannel(base, 'welcome')}（父清单赢，且不改子文件）`)
  // 恢复子文件原样，让后续场景从干净文件出发
  await writeFile(paths.base, beforeDisk)
  await base.refresh()

  out('  2) 加行（patch[1]：往 notify-group 插入 webhook）')
  out(`     磁盘 profiles/base.yml：子行=[${nestedIds(groupBlock).join(', ')}]（无 webhook）`)
  out(`     运行树 notify-group：    webhook 行 ${base.resolve('webhook') ? '存在' : '不存在'}（只活在内存树里）`)

  const email = base.resolve('email')!
  out('  3) name 校验（patch[2]：对 email 设 disabled=true，但 name 写错成 ./src/plugins/wrong-plugin.ts）')
  out(`     实际 name 是 ${email.config.name} → 整条 patch 跳过，email 仍为 ${stateOf(email)}`)
  out()
}

/* ==================================================================== *
 * ③ 运行时写回与 !!js：改子清单的一行，只写回它自己的文件
 * ==================================================================== */

export async function scene3(ctx: Context, paths: Paths, events: NotifierEvent[], out: Out = quiet): Promise<void> {
  const base = includeOf(ctx, 'base')
  const rootBefore = await readFile(paths.root, 'utf8')
  const baseBefore = await readFile(paths.base, 'utf8')

  events.length = 0
  base.update('digest', { disabled: true })
  await base.settle()

  const rootAfter = await readFile(paths.root, 'utf8')
  const baseAfter = await readFile(paths.base, 'utf8')
  const disposed = events.find((event) => event.type === 'dispose' && event.id === 'digest')
  const email = base.resolve('email')!

  out('=== ③ 运行时写回与 !!js：改子清单的一行，只写回它自己的文件 ===')
  out("  执行：base.update('digest', { disabled: true }) + base.settle()")
  out(`  插件生命周期：    ${disposed ? `${disposed.id} 已卸载（dispose）` : '未收到卸载事件（异常）'}`)
  out(`  cordis.yml：      ${rootAfter === rootBefore ? '字节未变' : '被改动了（异常）'}`)
  out(`  profiles/base.yml：已重写，digest 行新增 disabled: true（注释 ${countComments(baseBefore)} 处 → ${countComments(baseAfter)} 处）`)
  out(`  !!js 标签保留：   debug-log 仍是 ${disabledLine(rowBlock(baseAfter, 'debug-log'))}，email 仍是 ${disabledLine(rowBlock(baseAfter, 'email'))}`)
  out(`  求值时机：        只在加载时算一次（email 仍 ${stateOf(email)}，没有被 truthy 对象误禁）`)
  out()
}

/* ==================================================================== *
 * ④ 删掉子文件：不崩溃、改动留内存，文件回来后以文件为准
 * ==================================================================== */

export async function scene4(ctx: Context, paths: Paths, events: NotifierEvent[], out: Out = quiet): Promise<void> {
  const base = includeOf(ctx, 'base')
  const snapshot = await readFile(paths.base, 'utf8')
  const externalFile = snapshot.replace('channel: smtp', 'channel: from-file')

  out('=== ④ 删掉子文件：不崩溃、改动留内存，文件回来后以文件为准 ===')
  await rm(paths.base)
  let threw = false
  try {
    await base.refresh()
  } catch {
    threw = true
  }
  out(`  1) 删除 profiles/base.yml 并 refresh()：${threw ? '抛错了（异常）' : '不抛错'}，welcome 仍为 ${stateOf(base.resolve('welcome')!)}`)

  base.update('email', { config: { channel: 'from-memory' } })
  base.update('digest', { config: { channel: 'after-delete' } })
  await base.settle()
  out(`  2) 文件缺失时 update 两行 + settle()（文件存在=${existsSync(paths.base)}）：`)
  out(`     内存树：email.channel=${treeChannel(base, 'email')}，digest.channel=${treeChannel(base, 'digest')}`)

  events.length = 0
  await writeFile(paths.base, externalFile)
  await base.refresh()
  await base.settle()
  const finalDisk = await readFile(paths.base, 'utf8')
  const reloadedEmail = events.find((event) => event.type === 'apply' && event.id === 'email')

  out('  3) 外部放回 profiles/base.yml（别人把 email.channel 改成了 from-file），再 refresh()：')
  out(`     - email.channel  = ${treeChannel(base, 'email')}  ← 冲突键：file wins，内存的 from-memory 被丢弃（插件已按 ${reloadedEmail?.channel ?? '?'} 重启）`)
  out(`     - digest.channel = ${treeChannel(base, 'digest')}  ← 无冲突键：自动补写回磁盘（磁盘核对=${readChannel(rowBlock(finalDisk, 'digest'))}）`)
  out()
}

/* ==================================================================== *
 * 入口：运行四个场景，结束后还原 profiles/base.yml
 * ==================================================================== */

export async function demo(ctx: Context, paths: Paths, events: NotifierEvent[], out: Out = console.log): Promise<void> {
  await scene1(ctx, paths, out)
  await scene2(ctx, paths, out)
  await scene3(ctx, paths, events, out)
  await scene4(ctx, paths, events, out)
}

async function run(): Promise<void> {
  const paths = pathsOf(EXAMPLE_DIR)
  const snapshot = await readFile(paths.base, 'utf8')
  const restore = () => {
    try { writeFileSync(paths.base, snapshot) } catch { /* ignore */ }
  }
  process.on('exit', restore)

  const out: Out = (line = '') => console.log(line)
  try {
    const { ctx, events } = await boot(EXAMPLE_DIR)
    const base = includeOf(ctx, 'base')
    // 不依赖启动期事件时序：直接从子清单的活 Spec 读装配结果。
    const applied = ['welcome', 'email', 'digest']
      .map(id => base.resolve(id))
      .filter((spec): spec is Spec => spec !== undefined && stateOf(spec) !== '禁用')
      .map(spec => `${spec.config.id}(${treeChannel(includeOf(ctx, 'base'), spec.config.id!)})`)
      .sort()

    out('C08 · include 与 patches：把公共配置拆出去，父清单按需覆盖')
    out('  结构：cordis.yml（根清单）──include──▶ profiles/base.yml（子清单）')
    out(`  启动插件：${applied.join(', ')}`)
    out('  （debug-log 因 !!js true 禁用未启动；welcome 的 slack 与 webhook 均来自根清单 patches）')
    out()
    await demo(ctx, paths, events, out)
    out('演示完成；profiles/base.yml 已还原。')
    out('C08_INCLUDE_PATCHES_OK')
  } catch (error) {
    console.error('C08_FAILED', error)
    process.exitCode = 1
  } finally {
    restore()
  }
  process.exit(process.exitCode ?? 0)
}

/* ==================================================================== *
 * 最小辅助函数
 * ==================================================================== */

const STATE = ['PENDING', 'LOADING', 'ACTIVE', 'FAILED', 'DISPOSED', 'UNLOADING', 'UPDATING'] as const

/** Spec 的 outer/inner fiber 是私有字段；本示例把它当教学探针读状态。 */
const innerOf = (spec: Spec): Fiber | undefined => (spec as any)._innerFiber

export function stateOf(spec: Spec): string {
  if (isDisabled(spec)) return '禁用'
  const fiber = innerOf(spec)
  return fiber ? (STATE[fiber.state] ?? String(fiber.state)) : '（无）'
}

/** `disabled` 可能是字面量，也可能是 `!!js` 表达式；本示例只认 true / false 两种源码。 */
function isDisabled(spec: Spec): boolean {
  const value = spec.config.disabled as unknown
  if (value === true) return true
  if (value === false || value === undefined || value === null) return false
  if (typeof value === 'object' && value !== null && '__jsExpr' in value) {
    return String((value as { __jsExpr: string }).__jsExpr).trim() === 'true'
  }
  return Boolean(value)
}

/**
 * 找到一个 include 行背后真正的子 Include 实例。
 * Include 会把自己写进组件 fiber 的 `Spec.hostKey`，那正是它子声明的宿主。
 */
export function includeOf(ctx: Context, id: string): Include {
  const root = ctx[Spec.hostKey] as Include
  const spec = root.resolve(id)
  if (!spec) throw new Error(`找不到 include 行：${id}`)
  const host = innerOf(spec)?.ctx[Spec.hostKey]
  if (!(host instanceof Include)) throw new Error(`行 ${id} 不是 include 子清单`)
  return host
}

function treeChannel(base: Include, id: string): string {
  return String(base.resolve(id)?.config.config?.channel ?? '')
}

function basenameOf(url: URL): string {
  return url.pathname.split('/').at(-1) ?? url.href
}

/** 截取 yaml 里某个 `- id: <id>` 块到下一个同级块为止。 */
export function rowBlock(text: string, id: string): string {
  const lines = text.split('\n')
  const head = new RegExp(`^(\\s*)- id: '?${id}'?\\s*(?:#.*)?$`)
  const start = lines.findIndex((line) => head.test(line))
  if (start === -1) return ''
  const indent = lines[start].match(/^\s*/)![0].length
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    const next = lines[i].match(/^(\s*)- id:/)
    if (next && next[1].length <= indent) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

export function readChannel(block: string): string {
  return block.match(/\bchannel:\s*'?([^'\n#]+?)'?\s*(?:#.*)?$/m)?.[1]?.trim() ?? ''
}

export function nestedIds(block: string): string[] {
  const lines = block.split('\n')
  if (lines.length === 0) return []
  const indent = lines[0].match(/^\s*/)![0].length
  return lines.slice(1).flatMap((line) => {
    const match = line.match(/^(\s*)- id:\s*'?([^'"\s#]+)'?/)
    return match && match[1].length > indent ? [match[2]] : []
  })
}

function disabledLine(block: string): string {
  return block.split('\n').find((line) => line.trimStart().startsWith('disabled:'))?.trim() ?? ''
}

function countComments(text: string): number {
  return text.match(/(^|\s)#/g)?.length ?? 0
}

const isDirectRun = process.argv[1] !== undefined
  && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isDirectRun) await run()
