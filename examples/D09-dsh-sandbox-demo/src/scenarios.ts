/**
 * scenarios.ts —— 两个补场景（TODO §3 的 D09 缺口）的断言内核。
 *
 * S6 持久终端会话：同一 PTY 里 `cd` + `export` 之后，后续 send 仍看到新 cwd 与
 * 变量；一次性 `bash`/`pwsh` 工具与**新开的** PTY 都看不到——状态属于会话，
 * 不属于服务，更不属于一次性进程。
 *
 * S7 平台实现差异：把"本机拿到哪个 runner"打成表；对**本机不可用**的实现
 * 走一遍产品自己的 `confine()`，确认它抛 `SANDBOX_UNAVAILABLE` 而不是静默回落
 * 成裸执行（fail closed）。
 *
 * 两个场景都只读代码、不落盘、不需要 key；断言与打印分离，测试直接复用。
 *
 * @module dsh-sandbox-demo/scenarios
 *
 * 出题意图：把「持久终端到底持久在哪」变成可判定的对照实验——同一 PTY 里 cd/export
 *   之后仍看得到，一次性 exec 与**新开的** PTY 都看不到：状态属于会话，不属于服务。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K6] 状态属于会话不属于服务
 */

import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import {
  type RunnerName,
  type RunnerRow,
  type Refusal,
  type Selection,
  PLATFORM_CHAINS,
  RUNNERS,
  currentSelection,
  probeImplementations,
  probeRefusal,
  renderTable,
} from './platform.ts'
import {
  type ShellSession,
  expectReady,
  openShell,
  parseVar,
  sendLine,
  shellCommands,
  shellToolOutput,
} from './terminal.ts'
import { callTool } from './tools.ts'

/** 演示变量名：故意不叫 PATH 之类会被 shell 启动脚本改写的东西。 */
export const DEMO_VAR = 'DSH_DEMO_TOKEN'
/** 演示变量值。 */
export const DEMO_VALUE = 'kept-across-commands'

/** 一次"cwd + 变量"的观测。 */
export interface ShellState {
  readonly cwd: string
  readonly token: string
}

/** S6 的证据包。 */
export interface PersistentReport {
  readonly backend: string
  readonly sessionId: string
  readonly hasPid: boolean
  readonly motd: string
  readonly workspace: string
  readonly initial: ShellState
  readonly persisted: ShellState
  readonly oneShot: ShellState
  readonly fresh: ShellState
  readonly freshSessionId: string
  readonly sends: number
  readonly closed: boolean
  readonly remaining: number
}

/** S7 的证据包。 */
export interface PlatformReport {
  readonly platform: string
  readonly chains: ReadonlyArray<{ readonly platform: string; readonly chain: readonly RunnerName[] }>
  readonly rows: readonly RunnerRow[]
  readonly selected: Selection
  readonly expected: readonly RunnerName[]
  readonly refusal: Refusal | undefined
}

/** 物理路径归一（macOS 的 /tmp 是 /private/tmp 的符号链接）。 */
function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** 两份路径是否指向同一处。 */
export function samePath(left: string, right: string): boolean {
  return canonical(left) === canonical(right)
}

/** 读一次会话状态：cwd 与变量各一条命令（两条命令之间不重置任何东西）。 */
async function readShellState(ctx: Context, session: ShellSession, commands = shellCommands()): Promise<ShellState> {
  const cwdCommand = commands.cwd()
  const cwdReply = await sendLine(ctx, session, cwdCommand)
  expectReady(cwdReply)

  const varCommand = commands.printVar(DEMO_VAR)
  const varReply = await sendLine(ctx, session, varCommand)
  expectReady(varReply)

  return {
    cwd: cwdReply.output,
    token: parseVar(varReply.output),
  }
}

/** 跑一次一次性 exec（bash/pwsh 工具），返回剥掉退出标记的正文。 */
async function oneShot(ctx: Context, agent: Agent, command: string, commands = shellCommands()): Promise<string> {
  const result = await callTool(ctx, commands.tool, { command, description: '对比：一次性 shell 命令' }, agent)
  if (result.isError) throw new Error(`一次性 ${commands.tool} 失败：${result.content}`)
  return shellToolOutput(result.content)
}

/**
 * S6：持久会话 vs 一次性 exec。
 * @param ctx - 装配了 terminals / shell / sandboxPolicy 的上下文。
 * @param agent - 会话 owner（PTY 的授权主体）。
 * @returns 证据包，供打印与断言。
 */
export async function runPersistentTerminal(ctx: Context, agent: Agent): Promise<PersistentReport> {
  const commands = shellCommands()
  const workspace = process.cwd()
  const session = await openShell(ctx, agent, 'scenario-s6')
  let sends = 0
  try {
    // 起点：shell 从会话 cwd 起来，变量表是干净的。
    const initial = await readShellState(ctx, session, commands)
    sends += 2

    const target = tmpdir()
    expectReady(await sendLine(ctx, session, commands.cd(target)))
    expectReady(await sendLine(ctx, session, commands.exportVar(DEMO_VAR, DEMO_VALUE)))
    sends += 2

    // 同一进程里回读：cwd 与变量都还在。
    // [K6] 状态属于会话不属于服务：这里回读到的 cwd 与变量还在，是因为
    // spawn 之后那条 PTY 进程一直活着；下面的对照组会证明另外两种情况都看不到。
    const persisted = await readShellState(ctx, session, commands)
    sends += 2

    // 对照组一：一次性 exec（每次新进程）。
    const oneShotCwd = await oneShot(ctx, agent, commands.cwd(), commands)
    const oneShotVar = parseVar(await oneShot(ctx, agent, commands.printVar(DEMO_VAR), commands))

    // 对照组二：新开一个 PTY（状态属于会话，不属于服务）。
    const freshSession = await openShell(ctx, agent, 'scenario-s6-fresh')
    const fresh = await readShellState(ctx, freshSession, commands)
    sends += 2
    const freshSessionId = freshSession.id
    const freshClosed = await ctx.terminals.kill(agent, freshSession.id, 'S6 对照组结束')

    const closed = await ctx.terminals.kill(agent, session.id, 'S6 结束')
    const remaining = ctx.terminals.list(agent).length
    return {
      backend: session.backend,
      sessionId: session.id,
      hasPid: session.pid !== undefined,
      motd: session.motd,
      workspace,
      initial,
      persisted,
      oneShot: { cwd: oneShotCwd, token: oneShotVar },
      fresh,
      freshSessionId,
      sends,
      closed: closed && freshClosed,
      remaining,
    }
  } finally {
    // 断言失败也不留活会话：kill 幂等（关闭中返回 false）。
    for (const record of ctx.terminals.list(agent)) {
      await ctx.terminals.kill(agent, record.sessionId, 'S6 清理')
    }
  }
}

/**
 * S7：平台实现表 + 不可用实现的明确报错。
 * @param ctx - 装配了 sandbox / sandboxPolicy 的上下文。
 * @param agent - 取会话策略的 Agent。
 * @returns 证据包，供打印与断言。
 */
export async function runPlatformDifferences(ctx: Context, agent: Agent): Promise<PlatformReport> {
  const platform = process.platform
  const chains = Object.entries(PLATFORM_CHAINS).map(([name, chain]) => ({ platform: name, chain }))
  return {
    platform,
    chains,
    rows: await probeImplementations(),
    selected: await currentSelection(ctx, agent),
    expected: PLATFORM_CHAINS[platform] ?? [],
    refusal: await probeRefusal(),
  }
}

/**
 * S1 的边界自证：在工作区**外**写一个文件，沙箱必须拒绝。
 *
 * 「工作区内写成功」只证明通道通，不证明边界存在——裸跑也能成功。
 * 真正证明「走了沙箱」的是**越界被拒**：拒绝文案带沙箱方言
 * （`sandbox: file access denied ...`），且目标文件未真的落盘。
 *
 * @param ctx - 装配了 fs-sandbox / sandboxPolicy 的上下文。
 * @param agent - 取会话边界。
 * @param outsidePath - 工作区与平台临时区之外的目标路径。
 * @returns 拒绝文案（供打印）。
 */
export async function expectBoundaryBlocked(ctx: Context, agent: Agent, outsidePath: string): Promise<string> {
  const result = await callTool(ctx, 'write', { file_path: outsidePath, content: '不该写进去\n' }, agent)
  if (!result.isError) {
    throw new Error(`越界写未被沙箱拦截（裸执行？）：${outsidePath}`)
  }
  if (!/sandbox:|access denied|permission denied|operation not permitted/i.test(result.content)) {
    throw new Error(`越界写被拒，但文案不像沙箱拒绝：${result.content.slice(0, 120)}`)
  }
  if (existsSync(outsidePath)) {
    throw new Error(`越界写被拒但目标文件仍然落盘：${outsidePath}`)
  }
  return result.content
}

/**
 * S6 的硬断言。
 * @param report - {@link runPersistentTerminal} 的证据包。
 */
export function expectPersistentWorked(report: PersistentReport): void {
  const state = (value: ShellState): string => `cwd=${value.cwd} token=${value.token}`
  if (!samePath(report.initial.cwd, report.workspace)) {
    throw new Error(`新会话应当从工作区 cwd 起来：${state(report.initial)}，workspace=${report.workspace}`)
  }
  if (report.initial.token !== '<unset>') {
    throw new Error(`新会话的变量表应当是干净的：${state(report.initial)}`)
  }
  if (!samePath(report.persisted.cwd, tmpdir())) {
    throw new Error(`同一会话 cd 之后 cwd 应当保留：${state(report.persisted)}，期望 ${tmpdir()}`)
  }
  if (report.persisted.token !== DEMO_VALUE) {
    throw new Error(`同一会话 export 之后变量应当保留：${state(report.persisted)}`)
  }
  if (!samePath(report.oneShot.cwd, report.workspace)) {
    throw new Error(`一次性 exec 不应当继承会话 cwd：${state(report.oneShot)}`)
  }
  if (report.oneShot.token !== '<unset>') {
    throw new Error(`一次性 exec 不应当继承会话变量：${state(report.oneShot)}`)
  }
  if (!samePath(report.fresh.cwd, report.workspace) || report.fresh.token !== '<unset>') {
    throw new Error(`新开的 PTY 不应当继承旧会话状态：${state(report.fresh)}`)
  }
  if (!report.closed || report.remaining !== 0) {
    throw new Error(`会话关闭不彻底：closed=${report.closed}，remaining=${report.remaining}`)
  }
  if (report.sends < 6) {
    throw new Error(`跨命令次数太少，演示不成立：sends=${report.sends}`)
  }
}

/**
 * S7 的硬断言。
 * @param report - {@link runPlatformDifferences} 的证据包。
 */
export function expectPlatformWorked(report: PlatformReport): void {
  if (report.expected.length === 0) {
    throw new Error(`源码没有为平台 ${report.platform} 定义 runner 链（fail closed：confine() 必抛）`)
  }
  if (!report.expected.includes(report.selected.runner as RunnerName)) {
    throw new Error(
      `本机选中实现 ${report.selected.runner} 不在平台链 ${report.expected.join(' → ')} 里：${report.selected.argv.join(' ')}`,
    )
  }
  const expectedEnforcement = report.selected.runner === 'windows-acl' ? 'partial' : 'full'
  if (report.selected.enforcement !== expectedEnforcement) {
    throw new Error(`enforcement 应当为 ${expectedEnforcement}，实际 ${report.selected.enforcement}`)
  }
  for (const chain of report.chains) {
    for (const runner of chain.chain) {
      if (!report.rows.some(row => row.runner === runner)) {
        throw new Error(`探测表漏了 ${chain.platform} 链上的 ${runner}`)
      }
    }
  }
  if (report.rows.length !== RUNNERS.length) {
    throw new Error(`探测表应当覆盖 ${RUNNERS.length} 个实现，实际 ${report.rows.length}`)
  }
  const selectedRow = report.rows.find(row => row.runner === report.selected.runner)
  if (selectedRow?.verdict !== 'usable') {
    throw new Error(`选中的 ${report.selected.runner} 在本机探测里不是 usable：${selectedRow?.detail ?? '缺行'}`)
  }
  // 「走了沙箱」在这里成为硬断言：confine() 返回的 argv 必须是被 runner 包壳的。
  if (!report.selected.sandboxed) {
    throw new Error(`命令没有被沙箱包壳（裸执行）：argv=${report.selected.argv.join(' ')}`)
  }
  if (!report.rows.some(row => row.verdict === 'unusable')) {
    throw new Error('本机应当至少有一个不可用实现，否则"探测失败→报错"无从演示')
  }
  const windowsRow = report.rows.find(row => row.runner === 'windows-acl')
  if (report.platform !== 'win32') {
    if (windowsRow?.verdict !== 'skipped' || !windowsRow.detail.includes('Win32')) {
      throw new Error(`非 Windows 上应当跳过 windows-acl 探测并打印原因：${windowsRow?.detail ?? '缺行'}`)
    }
  } else if (windowsRow?.verdict !== 'usable') {
    throw new Error(`Windows 上 windows-acl 应当探测可用：${windowsRow?.detail ?? '缺行'}`)
  }
  if (report.refusal === undefined) {
    throw new Error('没有找到任何不可用链：无法演示 fail closed')
  }
  if (report.refusal.code !== 'SANDBOX_UNAVAILABLE' || report.refusal.name !== 'SandboxUnavailableError') {
    throw new Error(`不可用链应当抛 SandboxUnavailableError[SANDBOX_UNAVAILABLE]，实际 ${report.refusal.name}[${report.refusal.code}]`)
  }
  if (!report.refusal.message.includes('refusing to run the command unconfined')) {
    throw new Error(`报错文案没有说明"拒绝裸跑"：${report.refusal.message}`)
  }
}

/**
 * S6 的可读输出（放在这里，index 与测试打印同一份）。
 * @param report - 证据包。
 * @returns 多行文本。
 */
export function renderPersistentReport(report: PersistentReport): string {
  const state = (value: ShellState): string => `cwd=${value.cwd}，token=${value.token}`
  return [
    `后端：${report.backend}（terminal 注册表 + terminal-bash；PTY pid 存在=${report.hasPid}，启动输出=${report.motd.length > 0 ? '非空' : '空'}）`,
    `起点（${report.sessionId}）：${state(report.initial)}`,
    `第 1 次 send：cd ${tmpdir()}`,
    `第 2 次 send：export ${DEMO_VAR}=${DEMO_VALUE}`,
    `同一会话回读（本次运行共 ${report.sends} 次 send，主会话 6 次）：${state(report.persisted)}`,
    `一次性 exec（新进程）：${state(report.oneShot)}`,
    `新开 PTY（${report.freshSessionId}）：${state(report.fresh)}`,
    `关闭：${report.sessionId}+${report.freshSessionId} → ${report.closed}；剩余会话=${report.remaining}`,
  ].join('\n')
}

/**
 * S7 的可读输出（含定宽表）。
 * @param report - 证据包。
 * @returns 多行文本。
 */
export function renderPlatformReport(report: PlatformReport): string {
  const chainLines = report.chains.map(chain => `  ${chain.platform.padEnd(7)}→ ${chain.chain.join(' → ')}`)
  const table = renderTable(
    ['实现', '平台链', '本机探测（真实 confine 调用）'],
    report.rows.map(row => [
      row.runner,
      row.platforms.join(','),
      row.verdict === 'usable' ? `✅ ${row.detail}` : row.verdict === 'unusable' ? `⛔ ${row.detail}` : `⏭ ${row.detail}`,
    ]),
  )
  const refusal = report.refusal === undefined
    ? '封堵验证：跳过（本机所有候选链都可用）'
    : [
        `封堵验证：${report.refusal.label}`,
        `          → ${report.refusal.name}[${report.refusal.code}]`,
        `          → ${report.refusal.message}`,
      ].join('\n')
  return [
    `本机：${report.platform}/${process.arch}`,
    '平台 → 实现链（sandbox-local/src/index.ts:178 PLATFORM_CHAINS）：',
    ...chainLines,
    '本机能力探测（真实 confine()，不是查文件是否存在）：',
    table,
    `本次选中：${report.selected.runner}（${report.selected.program}），enforcement=${report.selected.enforcement}，`
      + `拒绝方言=${report.selected.denialSignatures.join('/')}`,
    `沙箱包壳：${report.selected.sandboxed ? '✅ 是（confine() 把命令包成受限 runner，见下面完整 argv）' : '⛔ 否（裸执行）'}`,
    `完整 argv：${JSON.stringify(report.selected.argv)}`,
    refusal,
  ].join('\n')
}
