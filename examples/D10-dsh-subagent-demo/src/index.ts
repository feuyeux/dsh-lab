/**
 * dsh-subagent-demo —— 委派（delegation）。前五场景全部离线（脚本化 LlmAdapter，不需要 key）；
 * S6 只探测四个外部 driver 的依赖，不启动外部进程：
 *   S1 委派工具与 provider：subagent / subagent_fork 两个工具、spawn / fork 两条 provider；
 *   S2 spawn：registry 直建子 agent，会话头记录 origin/深度归属；
 *   S3 fork：父会话先跑一个真实 turn，子会话带 seed 前缀 + inheritedEventCount；
 *   S4 真实委派工具：callTool('subagent') 激活子 agent，子继承父的模型路由跑完自己的 turn；
 *   S5 深度预算：maxDepth=1 时，深度 1 的子 agent 再委派被 provider 拒绝；
 *   S6 四个外部 driver：acp / claude-code / codex / dsh-sdk 的 provider 注册面与
 *      能力探测——缺可执行文件/凭据/协议端点时显式报错，绝不回落进程内 provider。
 * 关键认识：spawn 与 fork 的差别在会话层——独立上下文 vs 继承前缀；归属与预算在运行期层。
 * word-count 工具与脚本化适配器在 cordis.patch.yml 里声明，全程在位。
 * Node 与 Bun 双运行时：不挂 ptc，subprocess-local 只注册不 spawn，无需 Bun 补丁。
 *
 * 出题意图：把「委派」拆成三处可判定的差异——通道差在会话层（spawn 独立上下文 vs
 *   fork 复制前缀）、归属有两套（会话头元数据 vs manager 激活）、预算在 provider；
 *   再用四个外部 driver 的能力探测说明「注册面 ≠ 能力面」，缺失必须显式报错。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K1] 一个包装一个 provider 一个工具 ｜ [K2] 工具枚举前先 sort ｜ [K3] spawn 身份落在会话头
 *   [K4] fork 的 seed 是复制 ｜ [K5] 自称继承却拿不出前缀 ｜ [K6] 工具立即返回 activation
 *   [K7] 归属两套 ｜ [K8] 深度预算由 provider 执行 ｜ [K9] 注册面 ≠ 能力面
 *   [K10] 探测提前 ｜ [K11] 探测不抛、要求才抛 ｜ [K12] 绝不回落进程内 provider
 *   [K13] 装配全在 patch 清单
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query-sqlite'
import type {} from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  DriverCapabilityError,
  probeExternalDriver,
  requireExternalDriver,
  type ExternalDriverId,
  type ExternalDriverProbeConfig,
} from './drivers.ts'
import { callTool, preview } from './tools.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')

const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

// [K13] 装配全在 patch 清单：boot() 读两份 YAML 建服务树，委派栈与四个外部
// driver 的注册面全在 cordis.patch.yml 里声明——代码里没有一处 ctx.plugin()。
const ctx = await boot(
  'dsh-subagent-demo', CONFIG,
  loadOverlayPatches('dsh-subagent-demo', PATCH),
  undefined, BASE_URL,
)

function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}

const userMsg = (text: string) =>
  createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

const suffix = Date.now().toString(36)
const makeAgent = (tag: string, model: string) =>
  ctx.agents.create({
    sessionId: SessionId(`subagent-${tag}-${suffix}`),
    meta: { cwd: process.cwd() },
    agentOptions: { provider: 'lab-scripted', model },
  })

// word_count 工具与脚本化适配器由 patch 清单声明，boot 后已在位。

// ── S1：委派工具与 provider ────────────────────────────────────────────────
console.log('\n=== S1 委派工具与 provider ===')
{
  const names = ctx.tools.getAll().map(schema => schema.name)
  // [K2] 工具枚举前先 sort：Bun 的 Map 迭代序与 Node 不同，不排序则双运行时
  // 输出无法逐行对比——这是「双运行时逐行一致」的第一道保险。
  // @deepseek-ai/dsh-subagent
  // @deepseek-ai/dsh-tool-subagent
  // examples/D10-dsh-subagent-demo/src/plugins/word-count.ts
  const delegationTools = names.filter(name => name === 'subagent' || name === 'subagent_fork').sort()
  console.log(`委派工具：${delegationTools.join(', ')}`)
  assert(delegationTools.length === 2, '两个委派工具都应当注册')
  for (const providerName of ['spawn', 'fork']) {
    // [K1] 一个包装一个 provider 一个工具：同一个 tool-subagent 包装配两次
    // 才有两个工具；inheritsParentContext 区分两条通道的会话语义（spawn 从零
    // 开始、fork 继承父会话前缀），depthLimit 表示该 provider 能执行深度预算。
    const provider = ctx.subagents.getProvider(providerName)
    if (provider === undefined) throw new Error(`断言失败：provider ${providerName} 未注册`)
    console.log(`provider ${providerName}：inheritsParentContext=${provider.inheritsParentContext}，depthLimit=${provider.capabilities.depthLimit}`)
  }
}

// ── S2：spawn——独立子 agent 与运行期归属 ───────────────────────────────────
console.log('\n=== S2 spawn：独立子 agent ===')
{
  const handle = await makeAgent('s2', 's2')
  const child = await ctx.agents.create({
    sessionId: SessionId(`subagent-s2-child-${suffix}`),
    // rc.3 的子 agent 身份落在会话头元数据：origin + delegationDepth。
    // [K3] spawn 的子身份落在会话头：0.3.0-rc.2 的 agents.create() 没有
    // parentAgent 字段，也没有 roots() 枚举 API——origin 与 delegationDepth
    // 就是子 agent 的归属凭证，可回放、可审计。
    meta: { cwd: process.cwd(), origin: 'subagent', delegationDepth: 1 },
  })
  // registry 直建的子 agent：归属落在会话头（origin + delegationDepth），
  // 运行期 rootOf() 只认 manager 管理的激活（见 S4）。
  const childHeader = await ctx.sessionQuery.readSession(child.agent.id)
  const parentHeader = await ctx.sessionQuery.readSession(handle.agent.id)
  const listed = ctx.agents.list().some(agent => String(agent.id) === String(child.agent.id))
  console.log(`子 agent 已创建：会话头 origin=${childHeader.session.origin}，delegationDepth=${childHeader.session.delegationDepth}，父 origin=${parentHeader.session.origin ?? '(无)'}，注册表可见=${listed}`)
  assert(childHeader.session.origin === 'subagent' && childHeader.session.delegationDepth === 1, '会话头应当记录子 agent 身份与深度')
  assert(parentHeader.session.origin === undefined && listed, '父应当是普通会话，子应当在注册表里')
  await child.dispose()
  await handle.dispose()
  console.log('子 agent 与父 agent 已释放')
}

// ── S3：fork——继承父会话前缀 ───────────────────────────────────────────────
console.log('\n=== S3 fork：继承父会话前缀 ===')
{
  const handle = await makeAgent('s3', 'fork-parent')
  const parent = handle.agent
  // 先让父会话跑一个真实 turn，才有前缀可继承。
  parent.followup(userMsg('统计一下这段文本的词数'))
  await parent.whenIdle()
  const parentSnapshot = await ctx.sessionQuery.readSession(parent.id)
  console.log(`父会话事件数：${parentSnapshot.events.length}`)

  // fork 的语义在会话层：parentSession + isSeeded + 显式 seed。
  // [K5] 自称继承却拿不出前缀是自相矛盾的：设了 isSeeded 却不给 seed，
  // 会话构造直接失败——所以这里必须把父会话快照真的一起交进去。
  // [K4] fork 的 seed 是复制不是引用：前缀被真实复制进子会话日志，
  // inheritedEventCount 精确记录继承长度，前缀可回放、可审计。
  const forked = await ctx.agents.create({
    sessionId: SessionId(`subagent-s3-fork-${suffix}`),
    meta: {
      cwd: process.cwd(),
      parentSession: parent.id,
      isSeeded: true,
      origin: 'subagent',
      delegationDepth: 1,
    },
    seed: parentSnapshot.events,
    inheritedEventCount: parentSnapshot.events.length as never,
  })
  const snapshot = await ctx.sessionQuery.readSession(forked.agent.id)
  const prefixMatches = parentSnapshot.events.every((event, i) => snapshot.events[i]?.type === event.type)
  console.log(`fork 事件数：${snapshot.events.length}，继承前缀：${snapshot.inheritedEventCount}，前缀逐条同型：${prefixMatches}`)
  assert(snapshot.inheritedEventCount === parentSnapshot.events.length, '继承前缀长度不符')
  assert(prefixMatches, 'fork 前缀应当与父会话逐条同型')
  await forked.dispose()
  await handle.dispose()
}

// ── S4：真实委派工具——激活子 agent 并跑完它自己的 turn ─────────────────────
console.log('\n=== S4 真实 subagent 工具 ===')
const delegHandle = await makeAgent('s4', 'delegator')
let child: Agent
{
  const parent = delegHandle.agent
  // 工具立即返回 activation（子 agent 的名字），子在后台独立跑。
  // [K6] 委派工具立即返回 activation：不等子跑完，子继承父的兼容模型路由
  // 跑它自己的会话与 turn——父子会话完全独立。
  const started = await callTool(ctx, 'subagent', {
    description: '统计词数',
    prompt: '统计一下这段文本的词数，然后给出结论。',
  }, parent)
  const value = started.value as { kind?: string; name?: string } | undefined
  console.log(`工具返回：isError=${started.isError}，kind=${value?.kind}，name=${value?.name}，${preview(started.content, 160)}`)
  assert(!started.isError && value?.kind === 'activation', '委派工具应当返回 activation')

  const found = ctx.agents.list().find(agent => String(agent.id) !== String(parent.id))
  if (found === undefined) throw new Error('断言失败：子 agent 未出现在注册表里')
  child = found
  // 子继承父的兼容路由（lab-scripted / delegator），跑的是它自己的会话与 turn。
  await child.whenIdle()
  const childSnapshot = await ctx.sessionQuery.readSession(child.id)
  const toolCalls = childSnapshot.events.filter(event => event.type === 'tool/call').length
  const turns = childSnapshot.events.filter(event => event.type === 'turn/start').length
  console.log(`子 agent 跑完：事件 ${childSnapshot.events.length} 条，turn × ${turns}，tool/call × ${toolCalls}`)
  assert(turns === 1 && toolCalls === 1, '子 agent 应当独立跑完一个脚本化 turn')
  assert(String(child.id) !== String(parent.id), '子会话必须独立于父会话')
  // 工具激活的子是 manager 管理的激活：rootOf() 沿委派链回溯到活根。
  // [K7] 归属有两套，别混用：会话头元数据（持久，可审计）与 manager 激活
  // （运行期，rootOf() 能沿链回溯）；S2 那种 registry 直建的子没有运行期
  // owner，rootOf() 会抛 UNAUTHORIZED。
  const root = ctx.subagents.rootOf(child)
  console.log(`rootOf(子)===父：${root === parent}`)
  assert(root === parent, 'rootOf 应当回溯到父 agent')
}

// ── S5：深度预算——深度 1 的子 agent 不能再委派 ─────────────────────────────
console.log('\n=== S5 深度预算 ===')
{
  console.log(`subagents.resolveMaxDepth() = ${ctx.subagents.resolveMaxDepth()}`)
  // 深度预算由 provider 在每次委派时执行：子深度 1 再委派 → 深度 2 超限被拒。
  // [K8] 深度预算由 provider 执行、不是工具层的建议：超限直接变成模型可见的
  // 工具错误（isError=true），而不是一段日志。
  const blocked = await callTool(ctx, 'subagent', {
    description: '再委派一层',
    prompt: '试着再委派一个子 agent。',
  }, child)
  console.log(`深度 1 再委派：isError=${blocked.isError}，${preview(blocked.content, 100)}`)
  assert(blocked.isError && blocked.content.includes('exceeds maxDepth'), '深度预算应当拒绝超限委派')
  await delegHandle.dispose()
}

// ── S6：四个外部 driver——注册面与能力探测 ──────────────────────────────────
console.log('\n=== S6 四个外部 driver 的能力探测 ===')
{
  const driverIds: readonly ExternalDriverId[] = ['acp', 'claude-code', 'codex', 'dsh-sdk']
  // 与 cordis.patch.yml 里的部署配置一一对应：ACP 的 command 与子进程 env、
  // DSH SDK 的隔离 home。改 patch 时这里要同步。
  const config = (providerRegistered: boolean): ExternalDriverProbeConfig => ({
    providerRegistered,
    acp: {
      command: 'dsh',
      env: {
        DSH_HOME: dshHomePath('acp-child-home'),
        DEEPSEEK_API_KEY: process.env['DEEPSEEK_API_KEY'] ?? '',
      },
    },
    dshSdk: { home: dshHomePath('sdk-child-home') },
  })

  let available = 0
  let unavailable = 0
  for (const driver of driverIds) {
    // [K9] 注册面 ≠ 能力面：registerProvider() 只登记「名字 + 能力位 + start()」，
    // 四个包都不在注册期检查外部依赖——缺什么要等到第一次 start() 才暴露。
    const provider = ctx.subagents.getProvider(driver)
    if (provider === undefined) throw new Error(`断言失败：${driver} provider 应当注册`)
    const capabilities = provider.capabilities
    console.log(
      `${driver}：provider=已注册，capabilities(agentOptions=${capabilities.agentOptions}, `
      + `agentPreset=${capabilities.agentPreset}, outputSchema=${capabilities.outputSchema}, `
      + `depthLimit=${capabilities.depthLimit})，inheritsParentContext=${provider.inheritsParentContext}`,
    )
    const report = probeExternalDriver(driver, config(provider !== undefined))
    try {
      requireExternalDriver(report)
      available += 1
      // 探测成功也不启动真实外部调用：本示例只证明部署面齐备。
      console.log(`${driver}：可用（${report.endpoint}）→ 跳过真实调用（不 spawn 子进程）`)
    } catch (error: unknown) {
      if (!(error instanceof DriverCapabilityError)) throw error
      unavailable += 1
      // [K12] 绝不回落进程内 provider：错误码与文案都指到缺什么；不捕获后
      // 改走 spawn/fork——report.fallback = 'none' 是显式契约，不是默认值。
      console.log(`${driver}：不可用 ${error.message}`)
    }
  }
  console.log(`外部 driver：${driverIds.length} 个，可用 ${available}，不可用 ${unavailable}；失败均为显式错误，未回落 in-process`)
  assert(available + unavailable === driverIds.length, '四个 driver 都必须被探测')
}

await ctx.fiber.dispose()
console.log('\nSUBAGENT_OK')
