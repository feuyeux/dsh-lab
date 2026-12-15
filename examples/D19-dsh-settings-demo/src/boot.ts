/**
 * boot.ts —— 把「一个 profile + 一个 bundle + settings/config-editor」装配起来。
 *
 * 与 D01 的 `boot()` 用法只差一处：这里在 `prepare` 阶段 `ctx.provide('profileContext', …)`，
 * 因为 `settings` 与 `config-editor` 都 `inject = [..., 'profileContext']`。
 * profileContext 不是普通服务——它只由 dsh 启动器提供，包含 profile 目录、patch 路径、
 * harness home 与安装锚点；settings 的写入目标就是其中的 `patchPath`。
 *
 * 状态全部落在 `<示例>/.dsh-home/`：
 *   .dsh-home/profiles/<name>/package.json        profile 清单（dsh.profile.bundles = 本地 bundle）
 *   .dsh-home/profiles/<name>/cordis.patch.yml    settings 的写入目标（从 profile/ 骨架复制）
 *
 * @module d19-settings-demo/boot
 *
 * 出题意图：把「profile + bundle + settings/config-editor」这套装配讲清楚——
 *   namespace 的写入目标是 profile 里的 patch 文件，启动期还要自己补一道 required 闸。
 * 知识点锚点：[K6] [K12] [K13]（编号见 README「0 知识点清单」）
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { boot, loadOverlayPatches, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-settings'

/** 示例根目录（本文件在 `<root>/src/boot.ts`）。 */
export const DEMO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** 根清单：刻意留空的 `[]`。全部行来自 profile 的 bundle 层。 */
export const ROOT_CONFIG = join(DEMO_ROOT, 'cordis.yml')
/** 项目 patch 层：同样留空；保留它是为了与 D01/D15 的装配形状一致。 */
export const ROOT_PATCH = join(DEMO_ROOT, 'cordis.patch.yml')
/** profile 骨架目录（提交进仓库；运行时复制到 .dsh-home）。 */
export const PROFILE_TEMPLATE_DIR = join(DEMO_ROOT, 'profile')
/** 本地 bundle 的包名；它由 package.json 的 `link:./bundle` 装进 node_modules。 */
export const BUNDLE_NAME = 'd19-settings-bundle'

/** 示例自带的 harness home：不污染用户主目录。 */
export const HOME = join(DEMO_ROOT, '.dsh-home')
process.env.DSH_HOME = HOME

/** 要断言必须激活的行：本示例把两个 namespace 行当作「自管的 required 清单」。 */
export const REQUIRED_ENTRIES = ['meter', 'greeter'] as const

/** cordis 的 `FiberState` 是 const enum（没有运行时对象），ACTIVE 的值按源码镜像。 */
const FIBER_ACTIVE = 2 as Fiber['state']
/** 状态名，仅用于诊断输出。 */
const STATE_NAMES = ['PENDING', 'LOADING', 'ACTIVE', 'FAILED', 'DISPOSED', 'UNLOADING'] as const

/** 一个 profile 目录的绝对路径。 */
export function profileDir(name = 'd19'): string {
  return join(HOME, 'profiles', name)
}

/** 把 `profile/` 骨架复制成 `<home>/profiles/<name>/`；默认每次重置，保证输出可复现。 */
export function seedProfile(name = 'd19', options: { reset?: boolean; patchTemplate?: string } = {}): string {
  const dir = profileDir(name)
  const patchTemplate = join(PROFILE_TEMPLATE_DIR, options.patchTemplate ?? 'cordis.patch.yml')
  if (options.reset === false) {
    // 复用已有 profile：只补缺失文件，不覆盖用户层（上一次写入的覆盖行要留着）。
    mkdirSync(dir, { recursive: true })
    if (!existsSync(join(dir, 'package.json'))) copyFileSync(join(PROFILE_TEMPLATE_DIR, 'package.json'), join(dir, 'package.json'))
    if (!existsSync(join(dir, 'cordis.patch.yml'))) copyFileSync(patchTemplate, join(dir, 'cordis.patch.yml'))
    return dir
  }
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  copyFileSync(join(PROFILE_TEMPLATE_DIR, 'package.json'), join(dir, 'package.json'))
  copyFileSync(patchTemplate, join(dir, 'cordis.patch.yml'))
  return dir
}

/** 构造宿主在 prepare 阶段提供的 profileContext。 */
export function profileContextOf(name = 'd19'): ProfileContext {
  const dir = profileDir(name)
  return {
    name,
    dir,
    patchPath: join(dir, 'cordis.patch.yml'),
    // dsh 用安装包里的 package.json 作裸包名解析锚点；本示例的「安装」就是自己。
    installAnchor: join(DEMO_ROOT, 'package.json'),
    cwd: DEMO_ROOT,
    home: HOME,
    startedBundles: [BUNDLE_NAME],
    overlayPaths: [],
    telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
  }
}

/** 一次启动的产物。 */
export interface SettingsDemo {
  /** 装配好的 cordis 根 Context。 */
  readonly ctx: Context
  /** 提供给 settings/config-editor 的 profile 事实。 */
  readonly profile: ProfileContext
  /** 释放整棵树。 */
  dispose(): Promise<void>
}

/**
 * 启动示例服务树。
 * @param options.profileName - profile 名（同时是目录名），缺省 `d19`。
 * @param options.patchTemplate - `profile/` 下的 patch 模板名，缺省 `cordis.patch.yml`。
 * @param options.reset - 是否重建 profile 目录，缺省 true（保证每次输出可复现）。
 * @param options.audit - 启动后是否执行 `assertEntriesActive`，缺省 true。
 * @returns 根 Context、profileContext 与 dispose。
 */
export async function bootSettingsDemo(options: {
  profileName?: string
  patchTemplate?: string
  reset?: boolean
  audit?: boolean
} = {}): Promise<SettingsDemo> {
  const name = options.profileName ?? 'd19'
  seedProfile(name, { reset: options.reset, patchTemplate: options.patchTemplate })
  mkdirSync(HOME, { recursive: true })
  const profile = profileContextOf(name)
  // 层序：项目 patch → bundle 层 → profile 层（用户层最后，胜出）。
  // [K13] 写入目标是 profileContext.patchPath 指向的那份 profile patch 文件；
  // 层序决定「谁覆盖谁」：bundle 决定有哪些行，profile 决定用户怎么覆盖。
  const patches = [
    ...loadOverlayPatches('d19-settings-demo', ROOT_PATCH),
    ...readProfilePatches('d19-settings-demo', profile),
  ]
  const ctx = await boot(
    'd19-settings-demo',
    ROOT_CONFIG,
    patches,
    (root) => { root.provide('profileContext', profile) },
    pathToFileURL(DEMO_ROOT + '/').href,
  )
  await ctx.loader.await()
  try {
    if (options.audit !== false) assertEntriesActive(ctx, REQUIRED_ENTRIES)
  } catch (error) {
    // 审计失败也要回收已经挂起来的树，不把半个 app 留给调用方。
    await ctx.fiber.dispose()
    throw error
  }
  return {
    ctx,
    profile,
    async dispose() { await ctx.fiber.dispose() },
  }
}

/** 按 entry id 找 Loader 行。 */
export function entryOf(ctx: Context, id: string) {
  return [...ctx.loader.entries()].find((row) => row.options.id === id)
}

/** 按 entry id 找 fiber。 */
export function fiberOf(ctx: Context, id: string): Fiber | undefined {
  return entryOf(ctx, id)?.fiber
}

/** entry 当前状态名。 */
export function stateNameOf(ctx: Context, id: string): string {
  const state = fiberOf(ctx, id)?.state
  return state === undefined ? '(no fiber)' : STATE_NAMES[state] ?? String(state)
}

/** 判断 entry 是否 ACTIVE。 */
export function isActive(ctx: Context, id: string): boolean {
  return fiberOf(ctx, id)?.state === FIBER_ACTIVE
}

/**
 * 启动审计：本示例自管的 required 清单。
 *
 * app-boot 的全局 required 清单只认 dsh 自带的十个行 id（`agent-loop`、`tool-registry-native` …），
 * 且不支持扩展；`meter` / `greeter` 是可选的本地行，激活失败时 `boot()` 只 warn。
 * 所以本示例在这里补一道闸：行没 ACTIVE 就抛出，并把该行配置交给
 * `fiber.resolveConfig()` 复验——schema 的错误文案会点名字段。
 *
 * @param ctx - 启动后的根 Context。
 * @param ids - 必须 ACTIVE 的 entry id。
 * @throws 任一行未激活，错误信息含 entry id 与字段名。
 */
export function assertEntriesActive(ctx: Context, ids: readonly string[]): void {
  const problems: string[] = []
  for (const id of ids) {
    if (isActive(ctx, id)) continue
    const entry = entryOf(ctx, id)
    let detail = entry === undefined ? 'entry 不存在' : `fiber state=${stateNameOf(ctx, id)}`
    // [K12] 启动期 fail-loud：行没 ACTIVE 就抛，并在抛之前用 resolveConfig 复验一遍，
    // 好让 schema 的错误文案点名字段（app-boot 对本地可选行只 warn）。
    try {
      entry?.fiber?.resolveConfig(entry.options.config)
    } catch (error) {
      detail += `；配置被 schema 拒绝：${error instanceof Error ? error.message : String(error)}`
    }
    problems.push(`profile entry "${id}" 未激活（${detail}）`)
  }
  if (problems.length > 0) {
    throw new Error(`d19-settings-demo: ${problems.join(' | ')}`)
  }
}

/** 读取 settings 的写入目标文件。 */
export function readProfilePatch(profile: ProfileContext): string {
  return existsSync(profile.patchPath) ? readFileSync(profile.patchPath, 'utf8') : ''
}

/** 当前 namespace 的 revision（`describe()` 按 raw 配置重新计算）。 */
// [K6] revision 是读者视角的版本号：每次 describe() 按 raw entry config 重算，
// 不是文件 mtime、不跨进程持久化，重启从 0 开始。
export function revisionOf(ctx: Context, ns: string): number {
  const row = ctx.settings.describe().find((descriptor) => descriptor.ns === ns)
  if (row === undefined) throw new Error(`namespace "${ns}" 不在 describe() 里`)
  return row.revision
}
