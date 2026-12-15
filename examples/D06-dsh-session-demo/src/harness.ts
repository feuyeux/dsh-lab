/**
 * harness —— 装配入口与场景共用的小工具。
 *
 * 主程序（`src/index.ts`）与测试（`src/scenarios/*.test.ts`）都从这里拿同一个
 * context：`cordis.patch.yml` 是唯一装配来源，`boot()` 负责加载。
 * `.dsh-home` 固定落在**本示例目录内**（`DSH_HOME`），不读也不写用户主目录；
 * 所有会话文件、SQLite 索引都在这里，删掉即可回到干净状态。
 *
 * 出题意图：把「装配从哪来」这一层单独拎出来——本示例的所有服务都来自 cordis.patch.yml，
 *   boot() 是唯一入口，主程序与测试共用同一棵树。学完之后应当明白：换一套装配不需要改场景代码。
 * 知识点锚点：[K13] 装配走声明式：patch 清单是唯一装配来源，boot() 是唯一入口
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-query-sqlite'

/** 示例根目录（`README.md`、`cordis.patch.yml`、`fixtures/` 都在这一层）。 */
export const ROOT = fileURLToPath(new URL('..', import.meta.url))
/** 本示例独占的 `DSH_HOME`（gitignored）。 */
export const HOME = resolve(ROOT, '.dsh-home')
/** 会话日志后端根目录：与 patch 清单里 `dshHomePath('sessions')` 同一位置。 */
export const SESSIONS_ROOT = resolve(HOME, 'sessions')

const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')

/** 当前运行时标识（双运行时输出的首行）。 */
export function runtimeLabel(): string {
  return process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
}

/** 按根清单 + patch 层装配整套示例，返回已就绪的 context。 */
// [K13] 装配走声明式：cordis.patch.yml 是唯一装配来源，boot() 是唯一入口——
// 场景代码只管用服务，不负责搭树；主程序与测试都从这里拿同一棵 context。
export async function bootHarness(): Promise<Context> {
  process.env.DSH_HOME = HOME
  mkdirSync(HOME, { recursive: true })
  return boot(
    'dsh-session-demo', CONFIG,
    loadOverlayPatches('dsh-session-demo', PATCH),
    undefined, BASE_URL,
  )
}

/** 一条直接的用户消息。 */
export function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** 场景的打印开关（`pnpm start` 打印过程，测试里关掉只留断言）。 */
export interface ScenarioOptions {
  /** 是否打印过程，默认打印。 */
  readonly print?: boolean
}

/** 断言：失败即抛，消息统一前缀，双运行时措辞一致。 */
export function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}
