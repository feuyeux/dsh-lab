/**
 * harness —— 装配入口与场景共用的小工具。
 *
 * 三个场景与测试都从这里拿同一个 context：`cordis.patch.yml` 是唯一装配来源，
 * `boot()` 负责加载（与 D01/D04/D05 同一写法）。全部离线：模型侧只有
 * `scripted-adapter`，没有任何真实 provider 行，也不需要 LLM_API_KEY。
 *
 * 出题意图：把「装配」与「场景」彻底分开——场景只管跑一次 turn 并读日志，
 *   装配只有这一处入口，`start` 与 `pnpm test` 拿到的树完全一样，断言才有可比性。
 * 知识点锚点：[K5]（编号见 README「0 知识点清单」）
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')

/** 当前运行时标识（双运行时输出的首行）。 */
export function runtimeLabel(): string {
  return process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
}

// [K5] 装配的唯一来源：cordis.patch.yml + boot()——场景代码里没有任何 ctx.plugin()，
// 也没有任何按需加载的行开关；start 与 pnpm test 装配出的是同一棵树。
/** 按根清单 + patch 层装配整套示例，返回已就绪的 context。 */
export async function bootHarness(): Promise<Context> {
  const home = resolve(ROOT, '.dsh-home')
  process.env.DSH_HOME = home
  mkdirSync(home, { recursive: true })
  return boot('dsh-reliability-demo', CONFIG, loadOverlayPatches('dsh-reliability-demo', PATCH), undefined, BASE_URL)
}

/** 一条直接的用户消息。 */
export function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** 建一个模型路由已经固定的 agent（provider 固定 lab-relay，model 决定脚本）。 */
export function createAgent(ctx: Context, tag: string, model: string): Promise<{
  agent: Agent
  dispose: () => Promise<void>
}> {
  return ctx.agents.create({
    sessionId: SessionId(`reliability-${tag}-${Date.now().toString(36)}`),
    meta: { cwd: process.cwd() },
    agentOptions: { provider: 'lab-relay', model },
  })
}

/** 收集某个 session 的全部事件（按发生顺序），跑完场景后 off() 摘除。 */
export function captureSession(
  ctx: Context,
  agent: Agent,
): { events: SessionEvent[]; off: () => void } {
  const events: SessionEvent[] = []
  const off = ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (String(session.id) === String(agent.id)) events.push(event)
  })
  return { events, off }
}

/** 断言失败时抛错；`start` 与测试用同一套断言。 */
export function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}
