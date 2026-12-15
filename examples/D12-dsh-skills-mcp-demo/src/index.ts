/**
 * dsh-skills-mcp-demo —— 外部能力接入的八种形态，全部离线（不跑模型 turn，不需要 key）：
 *   S1 skill：目录即能力——发现、按需加载正文、调用策略（模型/用户手势）；
 *   S2 工作区指令：AGENTS.md 进基线上下文，按字节预算截断而不是报错；
 *   S3 MCP：自带 stdio server 实连，工具名带命名空间前缀 mcp__echo__*；
 *   S4 web：准入门控（when + resolve）——fetch 抓本机 HTTP 服务，scheme/凭据边界，
 *      search 缺 key 在准入阶段就不被放行；
 *   S5 hooks：Claude Code 的 hooks.json 原样跑在 dsh 的 tools/pre-execute 拦截缝上
 *      （真子进程 + 一次拦截 + 最严者胜的合并）；
 *   S6 extensions：cordis 树本身成为可查询对象（tool-cordis 的两个只读工具）；
 *   S7 plugin-inventory：pluginInventory 服务给出已装包 + 运行态快照；
 *   S8 ACP：进程内起 ACP server，跑完 initialize 能力协商，再探测两条错误路径。
 * 关键认识：能力是数据，装配是配置——skill 是目录、指令是文件、MCP 是外部
 * 进程、web 是 provider 注册、hooks 是拦截缝上的外部命令、cordis 树是被查询的
 * 对象、ACP 是另一条信仰同一套 agent 的协议入口；八者都不改工具管线本体。
 * Node 与 Bun 双运行时：hooks 要走 subprocess 缝，Bun 的 runner 分隔符补丁在
 * runtime/；MCP server 由 SDK 自己 spawn。
 *
 * 出题意图：把「给 agent 加能力」拆成八种形态，让学习者看清每种形态的能力本体
 *   落在哪一层（目录 / 文件 / 外部进程 / provider 注册 / 拦截缝 / 被查询的树 /
 *   运行态投影 / 协议入口），并亲手验证每一形态的装配落点。
 * 知识点锚点：[K1] [K2] [K3] [K4] [K5] [K6] [K7] [K8] [K9] [K10] [K11] [K12]（编号见 README「0 知识点清单」）
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as AcpPlugin from '@deepseek-ai/dsh-acp'
import type { Context } from '@deepseek-ai/cordis'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions'
import { SessionId } from '@deepseek-ai/dsh-session'
// 类型引入即声明合并：hook/invoked 与 hook/result 两个会话事件由该包 declare module 加进 SessionEventMap。
import type {} from '@deepseek-ai/dsh-hook-protocol'
import type { PluginInventorySnapshot } from '@deepseek-ai/dsh-host-plugin-inventory'
import type {} from '@deepseek-ai/dsh-skill'
import { createAcpLink, JsonRpcError } from './acp-transport.ts'
import { readHookWitness, writeHooksFixture } from './hooks-fixture.ts'
import { countByPhase, formatInventoryRow, toInventoryRows } from './plugin-inventory.ts'
import { callTool, preview } from './tools.ts'

/** 有界轮询：等谓词成立再继续，超时抛错——轮询失败要给出「等的是什么」，而不是让后面的断言替它背锅。 */
async function waitFor(predicate: () => boolean | Promise<boolean>, { timeoutMs = 10000, intervalMs = 10, what = '' } = {}) {
  const t0 = Date.now()
  while (!await predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${what}`)
    await new Promise((resolveTick) => setTimeout(resolveTick, intervalMs))
  }
}


const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const CONFIG = resolve(ROOT, 'cordis.yml')
const PATCH = resolve(ROOT, 'cordis.patch.yml')

const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
// 用户全局指令链也隔离到本工程 home：否则 ~/.agents 里的 AGENTS.md 会混进基线。
process.env.DSH_AGENTS_HOME = HOME
mkdirSync(HOME, { recursive: true })
// 离线演示要求 search 的缺 key 失败是确定的：环境里若已有 key 会真的发请求。
delete process.env.DEEPSEEK_API_KEY
// 清掉上一次运行现场写入的 skill：S1 的「初始发现 2 个」必须从干净状态开始。
rmSync(join(ROOT, 'skills', 'runtime-note'), { recursive: true, force: true })

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

// hooks 的 configPath 必须在 boot 前就位：hooks-claude-code 在 apply 时读一次配置，
// 错过这一刻就是「没有注册任何 hook」——而它只 warn 不报错（静默降级）。
const HOOKS = writeHooksFixture(ROOT, process.execPath)

const ctx = await boot(
  'dsh-skills-mcp-demo', CONFIG,
  loadOverlayPatches('dsh-skills-mcp-demo', PATCH),
  undefined, BASE_URL,
)

function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}

const suffix = Date.now().toString(36)
const handle = await ctx.agents.create({
  sessionId: SessionId(`skills-mcp-${suffix}`),
  meta: { cwd: process.cwd() },
})
const agent = handle.agent
const lookup = { cwd: process.cwd() }

// ── S1：skill 目录即能力 ───────────────────────────────────────────────────
console.log('\n=== S1 skill：目录即能力 ===')
{
  // [K1] skill 的发现只读 frontmatter（name/description/调用策略），正文不读——
  // 正文要等 skill 工具被调用时才渲染进上下文，所以列表里看不到内容。
  const initial = await ctx.skills.list(lookup)
  const names = initial.map(skill => skill.name)
  console.log(`初始发现：${initial.length} 个（${names.join(', ')}）`)
  assert(names.includes('demo-greeter') && names.includes('demo-private'), '自带 skill 未被发现')

  // skill 工具按需加载正文：GREETER-BODY-42 只在这一步才进上下文。
  const loaded = await callTool(ctx, 'skill', { name: 'demo-greeter' }, agent)
  console.log(`skill 工具加载正文：isError=${loaded.isError}，${preview(loaded.content, 100)}`)
  assert(!loaded.isError && loaded.content.includes('GREETER-BODY-42'), 'skill 正文加载失败')

  // [K2] 调用策略键是 kebab-case：disable-model-invocation: true 的 skill 对模型
  // 拒绝加载（只能走用户手势），user-invocable 管另一边。
  const priv = await callTool(ctx, 'skill', { name: 'demo-private' }, agent)
  console.log(`私有 skill 模型加载：isError=${priv.isError}，${preview(priv.content, 100)}`)
  assert(priv.isError && priv.content.includes('not available for model invocation'), '私有 skill 应当拒绝模型加载')

  // [K3] 能力是数据：现场写一个目录即完成装配，下一次 list 就能发现——
  // 不重启、不重载，watch 失效时用有界轮询等稳定。
  const dir = join(ROOT, 'skills', 'runtime-note')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), [
    '---',
    'name: runtime-note',
    'description: 运行时现场写入的 skill，演示发现是活的。',
    '---',
    '',
    '正文：能力是数据——写入目录即完成装配，无需重启。',
    '',
  ].join('\n'), 'utf8')
  await waitFor(async () => (await ctx.skills.list(lookup)).length >= 3, { intervalMs: 100, what: 'skills 目录发现 runtime-note' })
  const after = await ctx.skills.list(lookup)
  console.log(`现场写入 runtime-note 后：${after.length} 个（${after.map(skill => skill.name).join(', ')}）`)
  assert(after.some(skill => skill.name === 'runtime-note'), '新写入的 skill 未被发现')
}

// ── S2：工作区指令文件 ─────────────────────────────────────────────────────
console.log('\n=== S2 工作区指令文件 ===')
{
  // 项目根标记：默认 .git 会找到外层仓库根；换成自建标记把边界锁在本工程。
  mkdirSync(join(ROOT, '.dsh-project'), { recursive: true })
  writeFileSync(join(ROOT, 'AGENTS.md'), [
    '# 工作区指令',
    '',
    'MARKER: SKILLS-MCP-DEMO-7',
    '本文件由示例运行时写入，演示 AGENTS.md 如何进入基线上下文。',
    '',
  ].join('\n'), 'utf8')

  // 与插件 pre-step 同一条加载路径：discover → readBounded → render（预算截断）。
  const options = { cwd: process.cwd(), projectRootMarkers: ['.dsh-project'] }
  const baseline = await loadBaselineInstructions({ ...options, maxBytes: 65536 })
  if (baseline === undefined) throw new Error('断言失败：基线指令为空')
  const bytes = Buffer.byteLength(baseline.text, 'utf8')
  console.log(`AGENTS.md 进入基线：${baseline.text.includes('SKILLS-MCP-DEMO-7')}（渲染 ${bytes} 字节）`)
  assert(baseline.text.includes('SKILLS-MCP-DEMO-7'), '指令标记未出现在渲染文本里')

  // [K4] 预算是必填项：超了按候选链截断并报告 truncated，不报错——
  // 部分指令通常仍有用，报错等于把能用的也丢了。
  const tiny = await loadBaselineInstructions({ ...options, maxBytes: 64 })
  console.log(`预算 64 字节：truncated=${tiny?.truncated.length ?? 0} 个文件`)
  assert(tiny !== undefined && tiny.truncated.length >= 1, '小预算应当触发截断')
}

// ── S3：MCP 命名空间 ───────────────────────────────────────────────────────
console.log('\n=== S3 MCP 命名空间 ===')
{
  // boot 返回前 mcp-client 已完成连接 + 初始工具同步：工具此刻已在注册表。
  const tools = ctx.tools.getAll().map(schema => schema.name)
  console.log(`mcp__echo__echo 已注册：${tools.includes('mcp__echo__echo')}`)
  assert(tools.includes('mcp__echo__echo'), 'MCP 工具未注册（server 连接失败？）')

  // [K5] MCP 一个插件实例 = 一个 server：公开名是 mcp__<serverName>__<rawName>，
  // wire 上只发 rawName（echo）——命名空间是客户端这一侧的隔离。
  const echoed = await callTool(ctx, 'mcp__echo__echo', { text: '你好，MCP' }, agent)
  console.log(`调用：isError=${echoed.isError}，${preview(echoed.content, 80)}`)
  assert(!echoed.isError && echoed.content.includes('echo: 你好，MCP'), 'MCP 工具调用失败')
}

// ── S4：web 能力与执行边界 ─────────────────────────────────────────────
console.log('\n=== S4 web 能力与执行边界 ===')
{
  // [K6] 根注册表的当前条目就是可直接执行的集合：工具是否可调用由它此刻是否在
  // Agent 的可见集合里决定；没有再单独包一层「模型步准入」。
  const available = ctx.tools.getAll(agent).map(definition => definition.name)
  console.log(`Agent 可见 web_fetch：${available.includes('web_fetch')}；web_search：${available.includes('web_search')}`)
  assert(available.includes('web_fetch'), 'http fetch provider 匿名可用，应当可见')

  // 本机起一个 HTTP 服务当靶子：http provider 明确可达本机/内网，
  // 离线也能演示真实 fetch。
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('WEB-FETCH-OK-9')
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  try {
    const fetched = await callTool(ctx, 'web_fetch', { url: `http://127.0.0.1:${port}/` }, agent)
    console.log(`web_fetch 本机：isError=${fetched.isError}，${preview(fetched.content, 80)}`)
    assert(!fetched.isError && fetched.content.includes('WEB-FETCH-OK-9'), 'web_fetch 本机抓取失败')

    // 网络无关的传输边界：只容 http/https，URL 里不许带凭据。
    const ftp = await callTool(ctx, 'web_fetch', { url: 'ftp://example.invalid/x' }, agent)
    console.log(`ftp scheme：isError=${ftp.isError}，${preview(ftp.content, 80)}`)
    assert(ftp.isError && ftp.content.includes('unsupported URL scheme'), 'ftp 应当被拒')
    const cred = await callTool(ctx, 'web_fetch', { url: 'http://user:pass@example.invalid/' }, agent)
    console.log(`URL 带凭据：isError=${cred.isError}，${preview(cred.content, 80)}`)
    assert(cred.isError && cred.content.includes('credentials in URLs'), 'URL 凭据应当被拒')

    // [K7] 缺 key 时 search 仍然可见，但执行期明确失败（结构化错误），而不是静默跳过。
    const searched = await callTool(ctx, 'web_search', { queries: ['离线演示'] }, agent)
    console.log(`web_search 缺 key：isError=${searched.isError}，${preview(searched.content, 80)}`)
    assert(searched.isError, '缺 key 的 search 执行时应当明确失败')
  } finally {
    await new Promise<void>(r => server.close(() => r()))
  }
}

// ── S5：hooks 组 —— CC hook 跑在 dsh 的拦截缝上 ───────────────────────────
console.log('\n=== S5 hooks 组：Claude Code hook 跑在拦截缝上 ===')
{
  // [K8] hook 的**输入**是运行时不可见的（只活在子进程 stdin 上），所以 hook 脚本自己
  // 往 hooks/hook-witness.jsonl 落一份；这里按调用前后取差集。
  const witnessBefore = readHookWitness(HOOKS.witnessPath).length
  // 落库记录（hook/invoked / hook/result）走 session/event 订阅：同步读历史接口已废弃。
  const durable: { type: string; data: Record<string, unknown> }[] = []
  const off = ctx.on('session/event', (session, event) => {
    if (String(session.header.id) !== String(agent.session.header.id)) return
    if (event.type !== 'hook/invoked' && event.type !== 'hook/result') return
    durable.push({ type: event.type, data: JSON.parse(JSON.stringify(event.data)) as Record<string, unknown> })
  })

  const allowed = await callTool(ctx, 'mcp__echo__echo', { text: '你好，hooks' }, agent)
  const blocked = await callTool(ctx, 'mcp__echo__echo', { text: 'HOOK-DENY-ME' }, agent)
  off()

  const witness = readHookWitness(HOOKS.witnessPath).slice(witnessBefore)
  console.log(`两次调用共触发 ${witness.length} 个 hook 进程（matcher=mcp__echo__echo × 2 组 × 2 次）`)
  assert(witness.length === 4, `应当触发 4 个 hook 进程，实际 ${witness.length}`)

  // 放行那次：guard 组不表态（exit 0 无输出），allow 组说 allow → 合并 allow，工具照跑。
  console.log(`放行调用：isError=${allowed.isError}，${preview(allowed.content, 60)}`)
  assert(!allowed.isError && allowed.content.includes('echo: 你好，hooks'), '非拦截调用应当正常返回')

  // [K9] 拦截那次：allow 组仍说 allow，guard 组说 deny → 多 hook 命中同一拦截点时
  // 按最严者胜合并（deny > ask > allow），工具被挡。
  console.log(`拦截调用：isError=${blocked.isError}，${preview(blocked.content, 90)}`)
  assert(blocked.isError && blocked.content.includes('BLOCKED-BY-GUARD-HOOK'), 'guard 组应当拦下含 HOOK-DENY-ME 的调用')

  // hook 的输入：CC 的 stdin schema（session_id / hook_event_name / tool_name / tool_input / cwd）。
  const denyWitness = witness.filter(record => record.mode === 'guard').at(-1)
  if (denyWitness === undefined) throw new Error('断言失败：guard 组没有落见证记录')
  const input = denyWitness.payload
  console.log(`hook 输入（stdin）：${preview(JSON.stringify({
    session_id: input.session_id,
    hook_event_name: input.hook_event_name,
    tool_name: input.tool_name,
    tool_input: input.tool_input,
    cwd: input.cwd,
  }), 220)}`)
  assert(input.hook_event_name === 'PreToolUse' && input.tool_name === 'mcp__echo__echo', 'hook 输入应当是 CC 的 PreToolUse 载荷')
  assert((input.tool_input as { text?: string }).text === 'HOOK-DENY-ME', 'hook 输入里应当带着工具实参')
  assert(String(input.session_id) === String(agent.session.header.id), 'hook 输入里的 session_id 应当是本次会话')
  // hook 的**输出**：落库的 hook/result 把每次运行的 decision 记了下来。
  const results = durable.filter(event => event.type === 'hook/result')
  const invoked = durable.filter(event => event.type === 'hook/invoked')
  const decisions = results.map(event => String(event.data.decision))
  console.log(`hook 输出（落库）：invoked=${invoked.length} 条，result=${results.length} 条，decision=[${decisions.join(', ')}]`)
  assert(decisions.includes('deny') && decisions.includes('allow') && decisions.includes('pass'), '应当同时看到 deny / allow / pass 三种结论')
  assert(invoked.every(event => event.data.point === 'PreToolUse'), '两个 matcher 组都挂在 PreToolUse 上')
  const denied = results.find(event => event.data.decision === 'deny')
  console.log(`合并规则：allow + deny → deny（最严者胜）；deny 记录 exitCode=${String(denied?.data.exitCode)}，durationMs=${String(denied?.data.durationMs)}`)
}

// ── S6：extensions 组 —— cordis 树本身成为对象 ─────────────────────────────
console.log('\n=== S6 extensions 组：cordis 树成为可查询对象 ===')
{
  // provider 目录：host 侧四个第一方 provider + 任何已同步的 client provider。
  const listed = await callTool(ctx, 'cordis_inspect', {}, agent)
  assert(!listed.isError, `cordis_inspect 失败：${preview(listed.content, 120)}`)
  const providers = (listed.value as { providers: { platform: string; id: string; methods: { name: string }[] }[] }).providers
  console.log(`inspect provider：${providers.map(provider => `${provider.platform}/${provider.id}(${provider.methods.length})`).join('，')}`)
  assert(providers.some(provider => provider.platform === 'host' && provider.id === 'Config'), 'Config provider 未注册')

  // [K10] 列插件：Config.listConfigs 读的是**活的 Loader 树**（不是静态清单文件），
  // 每条给 Loader id、patch id、插件名与 Config 状态（schema / absent / unsupported / tree / inactive）。
  const directory = await callTool(ctx, 'cordis_inspect', {
    query: {
      platform: 'host',
      provider: 'Config',
      method: 'listConfigs',
      input: { limit: 100 },
    },
  }, agent)
  assert(!directory.isError, `listConfigs 失败：${preview(directory.content, 120)}`)
  // 工具的信封是 {platform, provider, method, data}——provider 自己的返回值在 data 里。
  const page = (directory.value as { data: {
    entries: { id: string; patchId: string; name: string; status: string }[]
    total: number
    nextOffset: number | null
  } }).data
  const statuses = new Map<string, number>()
  for (const entry of page.entries) statuses.set(entry.status, (statuses.get(entry.status) ?? 0) + 1)
  console.log(`列插件：total=${page.total} 条，nextOffset=${String(page.nextOffset)}，Config 状态分布=${[...statuses].map(([key, count]) => `${key}:${count}`).join(' ')}`)
  assert(page.total >= 25, `Loader 条目应当 ≥ 25，实际 ${page.total}`)
  // 本示例自己新挂的三组插件都在这棵树里——树是运行时的真相，不是静态清单。
  for (const id of ['@deepseek-ai/dsh-hooks-claude-code', '@deepseek-ai/dsh-tool-cordis', '@deepseek-ai/dsh-host-plugin-inventory']) {
    assert(page.entries.some(entry => entry.name === id), `插件 ${id} 应当出现在 Loader 树里`)
  }

  // 看某个插件的状态：单个 entry 会带 packageDir 与投影后的 JSON Schema。
  const target = page.entries.find(entry => entry.name === '@deepseek-ai/dsh-hooks-claude-code')
  if (target === undefined) throw new Error('断言失败：hooks 行不在 Loader 树里')
  const detail = await callTool(ctx, 'cordis_inspect', {
    query: {
      platform: 'host',
      provider: 'Config',
      method: 'listConfigs',
      input: { entry: target.id },
    },
  }, agent)
  assert(!detail.isError, `单条目查询失败：${preview(detail.content, 120)}`)
  const one = (detail.value as { data: {
    id: string
    status: string
    packageDir?: string
    acceptsMissing: boolean
    schema?: { anyOf?: { properties?: Record<string, unknown> }[]; properties?: Record<string, unknown> }
  } }).data
  const projectedFields = Object.keys(one.schema?.properties ?? one.schema?.anyOf?.[0]?.properties ?? {})
  console.log(`单条目：id=${one.id} status=${one.status} acceptsMissing=${one.acceptsMissing}`)
  // packageDir 只在 profile 组合了 pluginPackages 时才有；本示例是裸 boot，所以显示为空。
  console.log(`  packageDir=${one.packageDir ?? '（裸 boot 没有 pluginPackages，解析不到）'}`)
  console.log(`  Config 投影：顶层键=${Object.keys(one.schema ?? {}).join('/')}，字段=${projectedFields.join('/')}`)
  assert(one.status === 'schema', 'hooks-claude-code 声明了原生 Config，状态应当是 schema')
  assert(projectedFields.includes('configPath'), '投影里应当有 configPath 字段')
  assert(one.acceptsMissing === false, 'configPath 必填，所以空对象不被接受')
}

// ── S7：plugin-inventory —— 已装包 + 运行态 ────────────────────────────────
console.log('\n=== S7 plugin-inventory：已装包与其版本 ===')
{
  // 服务只做 Loader 投影（Remote-only，不 merge 进 Context 类型），这里按名字取。
  const gateway = ctx.get('pluginInventory') as unknown as { list(): Promise<PluginInventorySnapshot> } | undefined
  assert(gateway !== undefined, 'pluginInventory 服务未注册（patch 里没有挂 host-plugin-inventory？）')
  const snapshot = await gateway!.list()
  const rows = toInventoryRows(snapshot)
  // Loader 自己也有行：`cordis:include` 是把 patch 子树接进根清单的载体，不是已安装的包。
  const carriers = rows.filter(row => row.moduleName.startsWith('cordis:'))
  const plugins = rows.filter(row => !row.moduleName.startsWith('cordis:'))
  const phases = [...countByPhase(rows)].map(([phase, count]) => `${phase}:${count}`).join(' ')
  console.log(`Loader 行：${rows.length} 条 = 插件行 ${plugins.length} + Loader 载体行 ${carriers.length}（${carriers.map(row => row.moduleName).join(', ')}）`)
  console.log(`阶段分布：${phases}`)
  for (const row of plugins.slice(0, 5)) console.log(`  ${formatInventoryRow(row)}`)
  console.log(`  …（另 ${Math.max(0, plugins.length - 5)} 条同形，末条：${formatInventoryRow(plugins.at(-1) as (typeof plugins)[number])}）`)
  const unresolved = plugins.filter(row => row.version === '?')
  const resting = plugins.filter(row => row.phase !== 'active')
  console.log(`版本解析：${plugins.length - unresolved.length}/${plugins.length} 条命中已安装 package.json`)
  console.log(`非 active 的插件行：${resting.map(formatInventoryRow).join('; ') || '无'}`)
  assert(rows.length >= 25, `Loader 行应当 ≥ 25，实际 ${rows.length}`)
  assert(plugins.length >= 25, `插件行应当 ≥ 25，实际 ${plugins.length}`)
  assert(unresolved.length === 0, `插件行都应当解析出版本，未解析：${unresolved.map(row => row.moduleName).join(', ')}`)
  // 唯一没在跑的那一行是「平台二选一」被禁用的：非 Windows 上 pwsh 不启用。
  assert(resting.length === 1 && resting[0]?.enabled === false, '唯一非 active 的行应当是被禁用的平台分支')
  // [K11] 版本口径与 package.json 的精确 pin 一致——「pin」在这里是可断言的，不是口号：
  // inventory 只给运行态，版本是「装了什么」，由 src/plugin-inventory.ts 另找已安装清单补上。
  const hooksRow = rows.find(row => row.moduleName === '@deepseek-ai/dsh-hooks-claude-code')
  const pinned = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }).dependencies['@deepseek-ai/dsh-hooks-claude-code']
  assert(hooksRow?.version === pinned, `hooks-claude-code 版本应当与 package.json 的 pin 一致（${String(pinned)}），实际 ${String(hooksRow?.version)}`)
}

// ── S8：ACP —— 进程内握手 / 能力探测 ──────────────────────────────────────
console.log('\n=== S8 ACP：initialize 能力协商 + 错误路径 ===')
{
  // [K12] ACP 的 config.stream 是「消息级」双向流（上游留出的运行期传输覆盖）；
  // 生产用 ndJsonStream(stdio)，示例换成内存管道——没有子进程、没有 socket，
  // 握手也照样是真实协议。
  const link = createAcpLink()
  const acpPlugin = {
    name: 'acp-in-memory',
    inject: [...AcpPlugin.inject],
    apply(inner: Context) {
      AcpPlugin.apply(inner, {
        provider: 'demo-route',
        model: 'demo-model',
        stream: link.stream,
      } as unknown as Parameters<typeof AcpPlugin.apply>[1])
    },
  }
  const acpFiber = await ctx.plugin(acpPlugin)

  // ① 握手：客户端报自己的协议版本与能力，服务端回它支持的版本与能力。
  const initialized = await link.client.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: true },
    clientInfo: { name: 'd12-demo-client', version: '0.0.0' },
  })
  const agentInfo = initialized.agentInfo as { name?: string; version?: string }
  const caps = initialized.agentCapabilities as {
    mcpCapabilities?: { http?: boolean; sse?: boolean }
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean }
    sessionCapabilities?: Record<string, unknown>
  }
  console.log(`握手：protocolVersion=${String(initialized.protocolVersion)}（客户端报 1），对端=${agentInfo.name}@${agentInfo.version}`)
  console.log(`对端能力：mcp=${JSON.stringify(caps.mcpCapabilities)} prompt=${JSON.stringify(caps.promptCapabilities)}`)
  console.log(`会话能力：${Object.keys(caps.sessionCapabilities ?? {}).join(', ') || '—'}；authMethods=${JSON.stringify(initialized.authMethods)}`)
  assert(initialized.protocolVersion === 1, 'ACP 只支持协议版本 1')
  assert(caps.mcpCapabilities?.http === true, 'ACP server 应当声明 MCP http 能力')
  assert(caps.sessionCapabilities?.resume !== undefined, 'ACP server 应当声明 session/resume')
  // image=false 不是写死的：initialize 里真的去问过 llm 的模型信息与 attachments 服务，
  // 本示例两者都没配，所以探测结果是「不支持图片」——能力是探出来的，不是抄的。
  assert(caps.promptCapabilities?.image === false, '未挂 attachment/模型路由时图片能力应当为 false')

  // ② 错误路径一：参数不合规。ACP 用 JSON-RPC error 明确拒绝，不是静默降级。
  try {
    // mcpServers 必填（协议 schema），先给全，好让错误来自 ACP 自己的参数校验而不是 zod。
    await link.client.request('session/new', { cwd: 'relative/path', mcpServers: [] })
    throw new Error('断言失败：相对 cwd 应当被 ACP 拒绝')
  } catch (error) {
    if (!(error instanceof JsonRpcError)) throw error
    console.log(`错误路径（session/new 相对 cwd）：code=${error.code} message=${preview(error.message, 60)} data=${preview(JSON.stringify(error.data ?? null), 90)}`)
    assert(error.code === -32602, '非法参数应当是 -32602 invalid params')
    assert(error.message.includes('cwd must be an absolute path'), 'ACP 应当明确说出非法 cwd 的原因')
  }

  // ③ 错误路径二：未实现的方法。ACP 是白名单协议，没注册的方法一律 -32601。
  try {
    await link.client.request('session/does-not-exist', {})
    throw new Error('断言失败：未注册方法应当报错')
  } catch (error) {
    if (!(error instanceof JsonRpcError)) throw error
    console.log(`错误路径（未知方法）：code=${error.code} message=${preview(error.message, 60)}`)
    assert(error.code === -32601, '未知方法应当是 -32601 method not found')
  }

  await link.client.close()
  await acpFiber.dispose()
  console.log('ACP 链路已关闭（内存管道 EOF），没有起任何监听端口')
}

await handle.dispose()
await ctx.fiber.dispose()
console.log('\nSKILLS_MCP_OK')