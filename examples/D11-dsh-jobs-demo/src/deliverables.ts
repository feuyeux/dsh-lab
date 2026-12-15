/**
 * deliverables.ts —— S6：`deliverables`（present / workspace-changes）与 `workspace`
 * 的归属关系，跑在真实 turn 上。
 *
 * 三件事各自有独立的锚点，混在一起最容易讲错：
 *   - `deliverables/presented` 是**会话**里的一条事件：谁调 `present`，产物就记在谁的
 *     会话日志里（`present` 只认 `exec.agent.session`，不认目录）；
 *   - `workspace/changes` 也是**会话**事件，摘要留在 Host 的 `ctx.workspaceChanges`
 *     上，按 `(sessionId, seq)` 寻址；
 *   - `workspace` 账本记的是「目录 → 会话 id 列表」，成员资格由会话 **header cwd**
 *     （不可变）判定，不随 `workingDirectory.set()` 变。
 *
 * 所以本场景的归属结论是两句话：产物归声明它的会话，会话归 header cwd 登记的那个
 * workspace；换工作目录只改相对路径的解析基点，不改任何一层归属。
 *
 * 出题意图：把「产物归属」这件听起来含糊的事拆成三个独立锚点（会话事件 / 会话事件 +
 *   Host 摘要 / 目录账本），再用三条反向探针（跨会话查摘要、beta/sub 认成独立 workspace、
 *   跨 workspace 挂载）把「不串」变成可执行断言，而不是叙述。
 * 知识点锚点：[K9] present 的声明落在会话日志里，路径在声明时解析 ｜
 *   [K10] 变更摘要按 (sessionId, seq) 寻址，cwd 固定为 header cwd ｜
 *   [K11] workspace 账本记目录，成员资格由不可变的 header cwd 判定 ｜
 *   [K12] 换工作目录只改相对路径的解析基点，不改任何一层归属
 *
 * @module dsh-jobs-demo/deliverables
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { WorkspaceChangesSummary, WorkspaceFileDiff } from '@deepseek-ai/dsh-workspace-changes'
import type {} from '@deepseek-ai/dsh-tool-present/types'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-workspace-changes'
import { programs } from './scripted-adapter.ts'

/** 一条已声明产物的精简视图。 */
export interface DeliveredFile {
  /** 声明发生的那次 turn。 */
  readonly turn: number
  /** `present` 记下的绝对路径（声明时解析，之后不随目录变化）。 */
  readonly path: string
  /** 可选的说明。 */
  readonly description: string | undefined
}

/** 一份变更摘要的精简视图（`ctx.workspaceChanges.summary` 的投影）。 */
export interface SummaryFact {
  /** 承载摘要的 `workspace/changes` 事件序号，也是查询键。 */
  readonly seq: number
  readonly turn: number
  readonly cwd: string
  readonly total: number
  readonly added: number
  readonly deleted: number
  readonly files: readonly { readonly path: string; readonly display: string; readonly added: number; readonly deleted: number }[]
  /** 是否走的是 git 快照路径（无 git / 目录在仓库外时为 false，走整文件捕获）。 */
  readonly snapshot: boolean
}

/** S6 的全部可断言事实。 */
export interface DeliverableFacts {
  readonly alphaPath: string
  readonly betaPath: string
  readonly betaSubPath: string
  readonly alphaSession: string
  readonly betaSession: string
  readonly alphaWorkspaceId: string
  readonly betaWorkspaceId: string
  /** 清理后新建之前，账本里的 workspace 数（恒为 0，双次运行输出因此一致）。 */
  readonly workspaceCountAfterCleanup: number
  readonly workspaceCountAfterSetup: number
  /** 两个账本的会话归属：`[含 A, 含 B]`。 */
  readonly alphaAccounts: readonly [boolean, boolean]
  readonly betaAccounts: readonly [boolean, boolean]
  /** `alpha.attachSession(B)` 的拒绝文案。 */
  readonly attachMismatch: string
  readonly alphaDeliveries: readonly DeliveredFile[]
  readonly betaDeliveries: readonly DeliveredFile[]
  readonly alphaSummaries: readonly SummaryFact[]
  readonly betaSummaries: readonly SummaryFact[]
  /** α 产物的逐行比较（首条）。 */
  readonly alphaDiff: WorkspaceFileDiff
  /** 用 α 的会话 id 查 β 的摘要序号是否拿到了东西（必须为 false）。 */
  readonly crossLookupLeaks: boolean
  /** `beta/sub` 是否被当成独立 workspace（必须为 false）。 */
  readonly subDirectoryOwned: boolean
}

/** 场景产物：事实 + 关闭自己创建的 agent 的方法。 */
export interface DeliverableScenario {
  readonly facts: DeliverableFacts
  /** 关掉本场景创建的两个 agent（会话销毁后摘要随之消失）。 */
  dispose(): Promise<void>
}

/** 相对路径统一成斜杠形式，便于在 Node/Windows 上打印同一行。 */
function portable(path: string): string {
  return path.split(sep).join('/')
}

/**
 * 把目录做成一个自带的微型 git 仓库：只写 `HEAD` / `config` / `refs` / `objects`。
 *
 * 为什么不用 `git init`：安装器/开发工具桩在 macOS 上会弹窗，示例必须离线且无副作用；
 * 而这里只要让 `rev-parse` 认出「目录自己就是仓库根」，git 的 add/write-tree/diff-tree
 * 全部照常工作。没装 git 的机器上这些文件不影响任何东西——记录器会退化为整文件捕获。
 * @param directory - 要初始化的绝对目录。
 */
function initBareRepo(directory: string): void {
  const git = join(directory, '.git')
  mkdirSync(join(git, 'refs', 'heads'), { recursive: true })
  mkdirSync(join(git, 'objects'), { recursive: true })
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(git, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n')
}

/**
 * 从订阅到的事件流里抓 `deliverables/presented`。
 *
 * 为什么是订阅而不是同步读历史：rc.5 已把同步读会话历史的三个接口标成废弃并禁止新增
 * 调用（见 runtime/check-deprecated.mjs 的说明），示例只保留 `session/event` 这条活缝——
 * 事件在 append 的瞬间到达监听器，正是记录器与展示端生产上用的同一条路。
 * @param events - 本会话按 append 顺序收到的事件。
 * @returns 扁平化后的产物清单。
 */
function deliveriesOf(events: readonly SessionEvent[]): DeliveredFile[] {
  const deliveries: DeliveredFile[] = []
  for (const event of events) {
    // [K9] deliverables/presented 是**会话**里的一条事件：谁调 present，产物就记在谁的
    // 会话日志里（只认 exec.agent.session，不认目录）；路径在声明时解析成绝对路径，
    // 之后换目录也不会改写已交付的那一条。
    if (event.type !== 'deliverables/presented') continue
    for (const file of event.data.files) {
      deliveries.push({ turn: event.data.turn, path: file.path, description: file.description })
    }
  }
  return deliveries
}

/**
 * 从订阅到的事件流里抓 `workspace/changes`，再按 `(sessionId, seq)` 向服务要摘要。
 * @param ctx - host 上下文（摘要在 `ctx.workspaceChanges`）。
 * @param sessionId - 事件所属会话，也是查询键。
 * @param events - 本会话按 append 顺序收到的事件。
 * @returns 摘要投影。
 */
function summariesOf(ctx: Context, sessionId: SessionId, events: readonly SessionEvent[]): SummaryFact[] {
  const summaries: SummaryFact[] = []
  for (const event of events) {
    if (event.type !== 'workspace/changes') continue
    // [K10] 变更摘要按 (sessionId, seq) 寻址：事件只带 turn 号，摘要本体留在 Host 的
    // ctx.workspaceChanges 上。摘要里的 cwd 固定为 header cwd，不随 workingDirectory 变。
    const summary: WorkspaceChangesSummary | undefined = ctx.workspaceChanges.summary(sessionId, event.seq)
    if (summary === undefined) continue
    summaries.push({
      seq: event.seq,
      turn: summary.turn,
      cwd: summary.cwd,
      total: summary.total,
      added: summary.added,
      deleted: summary.deleted,
      files: summary.files.map(file => ({
        path: file.path, display: file.display, added: file.added, deleted: file.deleted,
      })),
      snapshot: summary.snapshot !== undefined,
    })
  }
  return summaries
}

/** 一次真实 turn：塞一条消息，等 agent 空闲（脚本化适配器负责产出 run_code）。 */
async function runTurn(handle: AgentHandle, text: string): Promise<void> {
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()
}

/**
 * 产物文件落在哪个 workspace 的目录树里：登记的是目录，所以按路径前缀判定，
 * 而不是要求文件所在目录本身就是一个登记项（`beta/sub` 不是）。
 * @param ctx - host 上下文（workspace 账本在 `ctx.workspaceRegistry`）。
 * @param file - 产物绝对路径。
 * @returns 拥有该路径的 workspace，或 undefined。
 */
function ownerOfFile(ctx: Context, file: string): Workspace | undefined {
  return ctx.workspaceRegistry.list().find(workspace =>
    file === workspace.path || file.startsWith(workspace.path + sep))
}

/**
 * 跑完 S6：造两个 workspace、两个会话、三次真实 turn（含一次目录切换），
 * 断言两层归属，最后把事实交回给调用方打印/复断。
 * @param ctx - 已 boot 的树（需要 workspace / deliverables / 脚本化适配器在位）。
 * @param root - workspace 目录的父目录（示例内是 `.dsh-home/workspace`，测试里是临时目录）。
 * @param log - 行输出函数；默认 `console.log`。
 * @returns 事实与清理句柄。
 */
export async function runDeliverables(
  ctx: Context,
  root: string,
  log: (line: string) => void = console.log,
): Promise<DeliverableScenario> {
  const relativePath = (path: string): string => portable(relative(root, path))

  // 账本是 durable 的：先清空上一次运行的登记，计数才能确定（S5 的 schedule 同理）。
  for (const workspace of ctx.workspaceRegistry.list()) await ctx.workspaceRegistry.delete(workspace.id)
  const workspaceCountAfterCleanup = ctx.workspaceRegistry.list().length

  const alphaPath = join(root, 'alpha')
  const betaPath = join(root, 'beta')
  const betaSubPath = join(betaPath, 'sub')
  for (const directory of [alphaPath, betaPath]) {
    rmSync(directory, { recursive: true, force: true })
    mkdirSync(directory, { recursive: true })
    initBareRepo(directory)
  }
  mkdirSync(betaSubPath, { recursive: true })

  const alpha = await ctx.workspaceRegistry.create(alphaPath)
  const beta = await ctx.workspaceRegistry.create(betaPath)
  const workspaceCountAfterSetup = ctx.workspaceRegistry.list().length
  log(`workspace 账本：清理后 ${workspaceCountAfterCleanup} 条 → 登记后 ${workspaceCountAfterSetup} 条（${alpha.title} / ${beta.title}）`)

  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const makeAgent = (tag: string, cwd: string, model: string): Promise<AgentHandle> => ctx.agents.create({
    sessionId: SessionId(`deliverables-${tag}-${suffix}`),
    meta: { cwd },
    agentOptions: { provider: 'lab-scripted', model },
  })
  const handleA = await makeAgent('alpha', alpha.path, 'deliverables-alpha')
  const handleB = await makeAgent('beta', beta.path, 'deliverables-beta')
  const sessionA = handleA.agent.session.id
  const sessionB = handleB.agent.session.id

  // 事件在 append 的瞬间经 `session/event` 到达这里：S6 用订阅而不是同步读历史，
  // 与记录器/展示端走同一条活缝（rc.5 已禁止新增同步读的调用）。
  const received = new Map<string, SessionEvent[]>([[String(sessionA), []], [String(sessionB), []]])
  const stopRecording = ctx.on('session/event', (session, event) => {
    received.get(String(session.id))?.push(event)
  })

  // 脚本化适配器按 model 排程序队列：每个 turn 的工具步取一条，回答步给文本。
  const alphaText = 'alpha line one\nalpha line two\n'
  const betaText = 'beta line one\n'
  const subText = 'sub note\n'
  programs.set('deliverables-alpha', [
    `const written = await tools.write({ file_path: 'report.md', content: ${JSON.stringify(alphaText)} })
const presented = await tools.present({ files: [{ path: 'report.md', description: 'alpha 报告' }] })
return { path: written.path, files: presented.files }`,
  ])
  programs.set('deliverables-beta', [
    `const written = await tools.write({ file_path: 'report.md', content: ${JSON.stringify(betaText)} })
const presented = await tools.present({ files: [{ path: 'report.md', description: 'beta 报告' }] })
return { path: written.path, files: presented.files }`,
    `const written = await tools.write({ file_path: 'notes.md', content: ${JSON.stringify(subText)} })
const presented = await tools.present({ files: [{ path: 'notes.md', description: '子目录记录' }] })
return { path: written.path, files: presented.files }`,
  ])

  let attachMismatch = ''
  try {
    await alpha.attachSession(sessionB)
  } catch (error) {
    attachMismatch = error instanceof Error ? error.message : String(error)
  }

  try {
    // [K11] workspace 账本记的是**目录**（持久化在 storage-domain 的 workspace 域），
    // 会话成员资格由不可变的 header cwd 判定——跨 workspace 挂载会被 header cwd 拒绝。
    await alpha.attachSession(sessionA)
    await beta.attachSession(sessionB)

    const alphaAccounts = [alpha.sessionIds.includes(sessionA), alpha.sessionIds.includes(sessionB)] as const
    const betaAccounts = [beta.sessionIds.includes(sessionA), beta.sessionIds.includes(sessionB)] as const
    log(`attach：alpha 账本 [A=${alphaAccounts[0]}, B=${alphaAccounts[1]}]；beta 账本 [A=${betaAccounts[0]}, B=${betaAccounts[1]}]`)
    log(`跨挂探测：alpha.attachSession(B) ${attachMismatch === '' ? '未拒绝（错）' : '被拒绝（header cwd 不匹配）'}`)
    assert(alphaAccounts[0] && !alphaAccounts[1], 'alpha 账本应当只含会话 A')
    assert(!betaAccounts[0] && betaAccounts[1], 'beta 账本应当只含会话 B')
    assert(attachMismatch.includes('its cwd resolves to'), `跨 workspace 挂载应当被 header cwd 拒绝：${attachMismatch}`)

    // ── turn 1：A 在 alpha 里产出并交付 report.md ──────────────────────────
    await runTurn(handleA, '在 alpha 里产出 report.md 并交付')
    // ── turn 1：B 在 beta 里产出同名 report.md（不同绝对路径） ─────────────
    await runTurn(handleB, '在 beta 里产出 report.md 并交付')

    // ── 换目录：解析基点与摘要根一起移动，产物归属不变 ───────────────────
    // [K12] workingDirectory.set() 会发 workspace-root/change；workspace-changes 的
    // recorder 跟着移动摘要根（cwd=beta/sub），产物的绝对路径仍在声明时定死，归属不变。
    await ctx.workingDirectory.set(handleB.agent, betaSubPath, new AbortController().signal)
    await runTurn(handleB, '在 beta/sub 里再产出一份 notes.md')

    const alphaEvents = received.get(String(sessionA)) ?? []
    const betaEvents = received.get(String(sessionB)) ?? []
    const alphaDeliveries = deliveriesOf(alphaEvents)
    const betaDeliveries = deliveriesOf(betaEvents)
    const alphaSummaries = summariesOf(ctx, sessionA, alphaEvents)
    const betaSummaries = summariesOf(ctx, sessionB, betaEvents)
    const alphaDiff = alphaSummaries[0] === undefined
      ? undefined
      : await ctx.workspaceChanges.diff(sessionA, alphaSummaries[0].seq, 0, new AbortController().signal)
    // 服务按会话寻址：拿 A 的会话 id 去查 B 的序号，绝不能取到 B 的摘要/内容。
    // （序号是每个会话日志各自的计数器，撞号是正常的——撞号也必须取到 A 自己那份。）
    const crossProbe = new AbortController().signal
    const crossSummaries = betaSummaries.map(summary => ctx.workspaceChanges.summary(sessionA, summary.seq))
    const crossDiffs = await Promise.all(betaSummaries.map(summary =>
      ctx.workspaceChanges.diff(sessionA, summary.seq, 0, crossProbe)))
    const crossLookupLeaks = crossSummaries.some(summary => summary?.cwd === beta.path)
      || crossDiffs.some(diff => diff !== undefined && JSON.stringify(diff).includes('notes.md'))
    const subDirectoryOwned = (await ctx.workspaceRegistry.resolveByPath(betaSubPath)) !== undefined

    // 产物：谁声明就记在谁的会话里，绝对路径在声明时定死。
    assert.equal(alphaDeliveries.length, 1, '会话 A 应当恰好一条 present 记录')
    assert.equal(betaDeliveries.length, 2, '会话 B 应当恰好两条 present 记录')
    assert(alphaDeliveries[0]?.path === join(alphaPath, 'report.md'), 'A 的产物应落在 alpha 目录')
    assert(betaDeliveries[0]?.path === join(betaPath, 'report.md'), 'B 的首条产物应落在 beta 目录')
    assert(betaDeliveries[1]?.path === join(betaSubPath, 'notes.md'), 'B 的第二条产物应落在 beta/sub')
    assert(alphaDeliveries[0]?.path !== betaDeliveries[0]?.path, '同名产物的绝对路径不应相同')
    assert(alphaDeliveries[0]?.turn === 1 && betaDeliveries[1]?.turn === 2, 'deliverable 的 turn 应当是声明它的那次 turn')

    // 目录归属：产物的目录各自属于哪个 workspace。
    assert(ownerOfFile(ctx, alphaDeliveries[0]?.path ?? '')?.id === alpha.id, 'alpha 目录应映射回 alpha 账本')
    assert(ownerOfFile(ctx, betaDeliveries[1]?.path ?? '')?.id === beta.id, 'beta/sub 应映射回 beta 账本')
    assert(subDirectoryOwned === false, 'beta/sub 不应被当成独立 workspace')

    // 变更摘要：每个会话只装自己目录里的改动，cwd 固定为 header cwd。
    assert.equal(alphaSummaries.length, 1, 'A 应当只有一份 turn 1 摘要')
    assert.equal(betaSummaries.length, 2, 'B 应当有两份摘要（turn 1 / turn 2）')
    const alphaSummary = alphaSummaries[0] as SummaryFact
    const betaSummary1 = betaSummaries[0] as SummaryFact
    const betaSummary2 = betaSummaries[1] as SummaryFact
    assert.equal(alphaSummary.cwd, alpha.path, 'A 摘要的 cwd 应是 alpha')
    assert.equal(betaSummary1.cwd, beta.path, 'B 摘要的 cwd 应始终是 beta（换目录不改 header cwd）')
    assert.equal(betaSummary2.cwd, betaSubPath, 'B 第二份摘要的 cwd 跟随 workspace-root/change 到 beta/sub')
    assert.equal(alphaSummary.total, 1, 'A 摘要只该列出自己的一个文件')
    assert.equal(alphaSummary.files[0]?.path, 'report.md', 'A 摘要的文件应相对 alpha')
    assert.equal(betaSummary1.files[0]?.path, 'report.md', 'B turn 1 摘要的文件应相对 beta')
    assert.equal(betaSummary2.files[0]?.path, 'notes.md', 'B turn 2 摘要应相对 beta/sub 记 notes.md')
    assert.equal(betaSummary2.files[0]?.display, 'notes.md', 'B turn 2 摘要的 display 应是 notes.md')
    assert(!alphaSummary.files.some(file => file.path.includes('notes.md')), 'A 摘要不应出现 B 的文件')
    assert(!betaSummaries.some(summary => summary.files.some(file => file.path.includes('alpha'))), 'B 摘要不应出现 A 的文件')
    // 行数：走 git 快照时与整文件捕获同值（新文件按新增行计），无 git 时只保证非零。
    for (const summary of [alphaSummary, betaSummary1, betaSummary2]) {
      if (summary.snapshot) assert.equal(summary.files[0]?.added, summary === alphaSummary ? 2 : 1, '快照路径的新增行数不符')
      else assert((summary.files[0]?.added ?? 0) >= 1, '捕获路径应当至少数出一行新增')
      assert.equal(summary.files[0]?.deleted, 0, '新文件不该有删除行')
    }
    assert.equal(crossLookupLeaks, false, '拿 A 的会话 id 查 B 的摘要序号不应命中（按会话寻址）')
    assert(alphaDiff !== undefined && alphaDiff.kind === 'text', 'A 的产物应当能取到逐行比较')
    const diff = alphaDiff as Extract<WorkspaceFileDiff, { kind: 'text' }>
    assert.equal(diff.before, false, 'A 的产物在 turn 开始时还不存在')
    assert.equal(diff.after, true, 'A 的产物在 turn 结束时存在')
    const plus = diff.hunks.flatMap(hunk => hunk.lines).filter(line => line.startsWith('+'))
    assert(plus.length > 0 && plus.every(line => line.includes('alpha line')), `diff 应只含 alpha 的内容：${plus.join(' | ')}`)
    assert(!JSON.stringify(diff).includes('beta line'), 'A 的 diff 不应混入 B 的内容')

    // ── 打印（不含随机 id / 绝对路径，双运行时逐行可比） ────────────────────
    const printDeliveries = (label: string, deliveries: readonly DeliveredFile[]): void => {
      for (const delivery of deliveries) {
        log(`${label}：delivered turn=${delivery.turn} path=${relativePath(delivery.path)} desc=${delivery.description ?? '(无)'}`)
      }
    }
    const printSummary = (label: string, summary: SummaryFact): void => {
      const files = summary.files.map(file => `${file.display}(+${file.added}/-${file.deleted})`).join(' ')
      log(`${label}：摘要 turn=${summary.turn} cwd=${relativePath(summary.cwd)} total=${summary.total} added=${summary.added} deleted=${summary.deleted} files=${files}`)
    }
    printDeliveries('turn 1（alpha）', [alphaDeliveries[0] as DeliveredFile])
    printSummary('turn 1（alpha）', alphaSummary)
    log(`turn 1（alpha）：diff[0] ${diff.kind} before=${diff.before} after=${diff.after} hunks=${diff.hunks.length} 首行=${plus[0] ?? '(无)'}`)
    printDeliveries('turn 1（beta）', [betaDeliveries[0] as DeliveredFile])
    printSummary('turn 1（beta）', betaSummary1)
    printDeliveries('turn 2（beta，cwd 已切到 beta/sub）', [betaDeliveries[1] as DeliveredFile])
    printSummary('turn 2（beta）', betaSummary2)
    log(`归属：目录 report.md → alpha 账本；beta/sub/notes.md → beta 账本；声明分别落在会话 A / 会话 B 的日志里`)
    log(`不串：alpha 摘要=${alphaSummary.total} 条、cwd=alpha；beta 摘要=${betaSummaries.length} 条、cwd 跟随 turn 移动；跨会话查摘要=${crossLookupLeaks}`)
    stopRecording()

    return {
      facts: {
        alphaPath,
        betaPath,
        betaSubPath,
        alphaSession: String(sessionA),
        betaSession: String(sessionB),
        alphaWorkspaceId: String(alpha.id),
        betaWorkspaceId: String(beta.id),
        workspaceCountAfterCleanup,
        workspaceCountAfterSetup,
        alphaAccounts,
        betaAccounts,
        attachMismatch,
        alphaDeliveries,
        betaDeliveries,
        alphaSummaries,
        betaSummaries,
        alphaDiff,
        crossLookupLeaks,
        subDirectoryOwned,
      },
      async dispose() {
        await handleA.dispose()
        await handleB.dispose()
      },
    }
  } catch (error) {
    stopRecording()
    await handleA.dispose().catch(() => {})
    await handleB.dispose().catch(() => {})
    throw error
  }
}
