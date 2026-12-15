/**
 * platform.ts —— "当前平台拿到哪个沙箱实现"以及"探测失败就明确报错"。
 *
 * 事实来源（只读源码快照）：
 * - 平台 → runner 链是**按平台先选、再对多候选做功能探测**：
 *   `sandbox-local/src/index.ts:178`（`PLATFORM_CHAINS`）与 `:553-560`（`chainVerdict`）。
 *   linux 有 `bwrap`、`landlock` 两跳，靠探测仲裁；darwin 只有 `seatbelt`、
 *   win32 只有 `windows-acl`，单候选**免探测**直接信任。
 * - 探测是功能性的，不是查文件：`probeRunner` 对 bwrap 真跑一遍 profile、
 *   对 Landlock 跑 `landlock-run --probe`、对 Seatbelt 跑 `sandbox-exec -p`、
 *   对 windows-acl 跑受限令牌 runner（`sandbox-local/src/index.ts:528-546`）。
 * - 全部候选都不可用时**fail closed**：抛 `SandboxUnavailableError`
 *   （`sandbox/src/index.ts:148`），绝不把原 argv 还给调用方。
 *
 * 本模块用 `SandboxInternals`（源码文档化的测试缝，`sandbox-local/src/index.ts:134`）
 * 在**任意主机**上评估任意平台的链：同一个 runner 在链里出现两次，就强制它走
 * 真实探测分支（单候选是被免探测信任的）。这样 macOS 上也能把 Linux/Windows 的
 * 判定摆出来，且判定来自**本机真实探测**，不是硬编码的假结果。
 *
 * @module dsh-sandbox-demo/platform
 *
 * 出题意图：把「本机拿到哪个沙箱实现」摆成一张**由真实探测得出**的表，让学习者
 *   看到平台链不是配置而是源码事实、多候选要靠功能探测仲裁、不可用必须 fail closed。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K3] workspaceRoot 取会话 cwd ｜ [K7] 平台链先选后探测 ｜ [K8] 探测是功能性的
 *   [K9] 候选全不可用即 fail closed ｜ [K10] argv 反推实现
 */

import { basename } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

/** 四个本地 runner（与 `sandbox-local` 的 `SelectedRunner['runner']` 同集）。 */
export type RunnerName = 'bwrap' | 'landlock' | 'seatbelt' | 'windows-acl'

/** 全部 runner，表格按这个顺序打。 */
export const RUNNERS: readonly RunnerName[] = ['bwrap', 'landlock', 'seatbelt', 'windows-acl']

/**
 * 平台 → 链（源码事实的镜像，`sandbox-local/src/index.ts:178`）。
 * 顺序即偏好：多候选按序探测，第一个通过的就是选中的。
 */
// [K7] 平台链先选后探测：linux 有 bwrap / landlock 两跳（靠探测仲裁），
// darwin 只有 seatbelt、win32 只有 windows-acl，单候选**免探测**直接信任。
export const PLATFORM_CHAINS: Record<string, readonly RunnerName[]> = {
  linux: ['bwrap', 'landlock'],
  darwin: ['seatbelt'],
  win32: ['windows-acl'],
}

/** 每个 runner 的执法完整度声明（`sandbox-local/src/index.ts:196`）。 */
export const STATIC_ENFORCEMENT: Record<RunnerName, 'full' | 'partial'> = {
  bwrap: 'full',
  landlock: 'full',
  seatbelt: 'full',
  // NTFS 硬链接可绕开路径、读不受限、被包 SID ACL 过的树读不到：只承诺 partial。
  'windows-acl': 'partial',
}

/** 一次探测的行。 */
export interface RunnerRow {
  readonly runner: RunnerName
  /** 哪些平台的链里会出现它。 */
  readonly platforms: readonly string[]
  /** 本机探测结论。`skipped` 只在"该实现只可能存在于别的平台"时出现。 */
  readonly verdict: 'usable' | 'unusable' | 'skipped'
  /** 判定证据（真实 confine 调用结果或跳过原因）。 */
  readonly detail: string
}

/** 一次真实 `confine()` 的结果摘要。 */
export interface Selection {
  readonly runner: RunnerName | 'unknown'
  readonly program: string
  readonly argv: readonly string[]
  readonly enforcement: string
  readonly denialSignatures: readonly string[]
  /** 命令是否真的被沙箱包壳（argv 里带 runner 入口和该 runner 自己的 profile 参数），而非裸执行。 */
  readonly sandboxed: boolean
}

/** 探测失败时的结构化证据。 */
export interface Refusal {
  /** 被评估的链的人类可读标签。 */
  readonly label: string
  readonly chain: readonly RunnerName[]
  readonly code: string
  readonly name: string
  readonly message: string
}

/** `confine` 的最小结构（跨包类型不可解析时也能描述接缝形状）。 */
interface Confiner {
  confine(
    argv: readonly string[],
    policy: { mode: 'read-only' | 'workspace-write'; workspaceRoot: string },
    signal?: AbortSignal,
  ): Promise<{ argv: string[]; enforcement: string; denialSignatures: readonly string[] }>
}

/** 探测子进程的时限：真实探测都很快，超时即视为不可用。 */
const PROBE_TIMEOUT_MS = 2_000

/**
 * 从 runner argv 认出实现——产品没有"我选了谁"的公开字段，argv[0] 就是证据。
 * @param argv - `confine()` 返回的 argv。
 * @returns 实现名，认不出时 `unknown`。
 */
// [K10] argv 反推实现：产品没有「我选了谁」的公开字段，confine() 返回的
// argv[0] 就是证据——认出程序名才算知道这条链实际用的是哪个 runner。
export function runnerFromArgv(argv: readonly string[]): RunnerName | 'unknown' {
  const program = argv[0] ?? ''
  if (basename(program) === 'bwrap') return 'bwrap'
  if (basename(program) === 'sandbox-exec') return 'seatbelt'
  if (program.includes('landlock-run')) return 'landlock'
  // windows-acl 的 runner 既可能是构建产物 lib/runner.js，也可能是源码形态的
  // src/runner.ts（开发态经 tsx 拉起），两者路径里都带包名。
  if (argv.some(arg => arg.includes('dsh-sandbox-windows-acl') || /[\\/]runner\.(?:js|ts)$/.test(arg))) {
    return 'windows-acl'
  }
  return 'unknown'
}

/**
 * 在一个独立 Context 上造一个只用于探测的 provider：不污染真实树的缓存 verdict。
 * @param chain - 要评估的链；同一个 runner 重复两次表示"强制走真实探测"。
 * @returns provider 与它的释放函数。
 */
function isolatedProvider(chain: readonly RunnerName[]): { provider: Confiner; dispose(): Promise<void> } {
  const context = new Context()
  const provider = new LocalSandboxProvider(context, {
    runnerCommand: [],
    runnerFailureSignatures: [],
    probeTimeoutMs: PROBE_TIMEOUT_MS,
  })
  provider.internals = { chain: [...chain] }
  return {
    provider: provider as unknown as Confiner,
    dispose: () => context.fiber.dispose(),
  }
}

/** 把一次失败的 confine 压成一行证据。 */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return `非 Error 抛出：${String(error)}`
  const code = (error as { code?: unknown }).code
  const suffix = typeof code === 'string' ? `[${code}]` : ''
  return `${error.name}${suffix}`
}

/**
 * 对每个实现做一次真实能力探测（本机执行）。
 *
 * 只在"该实现只可能存在于其他平台"时跳过：`windows-acl` 依赖 Win32 受限令牌 API，
 * 在非 Windows 主机上跑它的 runner 没有意义，跳过并打印原因。
 * @returns 四行探测结果，顺序同 {@link RUNNERS}。
 */
export async function probeImplementations(): Promise<RunnerRow[]> {
  const rows: RunnerRow[] = []
  for (const runner of RUNNERS) {
    const platforms = Object.entries(PLATFORM_CHAINS)
      .filter(([, chain]) => chain.includes(runner))
      .map(([platform]) => platform)
    if (runner === 'windows-acl' && process.platform !== 'win32') {
      rows.push({
        runner,
        platforms,
        verdict: 'skipped',
        detail: `跳过探测：本机 ${process.platform} 没有 Win32 受限令牌 API（该实现只能跑在 Windows）`,
      })
      continue
    }
    const { provider, dispose } = isolatedProvider([runner, runner])
    try {
      // [K8] 探测是功能性的，不是查文件是否存在：每个 runner 都要真跑一遍
      // confine()（bwrap 跑 profile、Landlock 跑 --probe、Seatbelt 跑 -p、
      // windows-acl 跑受限令牌 runner）——「二进制在」不等于「能用」。
      const confined = await provider.confine(['true'], { mode: 'read-only', workspaceRoot: process.cwd() })
      rows.push({
        runner,
        platforms,
        verdict: 'usable',
        detail: `可用：confine() 通过 → ${basename(confined.argv[0] ?? '')}，enforcement=${confined.enforcement}`,
      })
    } catch (error) {
      rows.push({ runner, platforms, verdict: 'unusable', detail: `不可用：${describeFailure(error)}（探测未通过）` })
    } finally {
      await dispose()
    }
  }
  return rows
}

/**
 * 命令是否真的被沙箱包壳：argv 里既要有 runner 入口（见 {@link runnerFromArgv}），
 * 又要带该 runner 自己的 profile 参数与 `--` 分隔符——两者都在，才说明这条命令
 * 交给受限 runner 代跑，而不是原样的裸 `pwsh` / `bash` 进程。
 *
 * @param argv - `confine()` 返回的 argv。
 * @returns 是否沙箱化。
 */
// [K10] argv 反推实现："走了沙箱"不是猜出来的，而是看 confine() 把命令包成了什么——
// 第一段是不是受限 runner、带不带该 runner 的 profile 参数，就是它是沙箱执行还是裸执行的铁证。
export function isSandboxedArgv(argv: readonly string[]): boolean {
  if (!argv.includes('--')) return false
  switch (runnerFromArgv(argv)) {
    case 'bwrap': return argv.includes('--ro-bind')
    case 'landlock': return argv.includes('--ro') || argv.includes('--rw')
    case 'seatbelt': return argv.includes('-p')
    case 'windows-acl': return argv.includes('--mode')
    default: return false
  }
}

/**
 * 问真实装配树：这条会话的 `confine()` 实际把命令包成了什么。
 * @param ctx - 已装配 `sandbox` 与 `sandboxPolicy` 的上下文。
 * @param agent - 取它的会话策略（workspaceRoot 与 mode）。
 * @returns 选中的实现、argv、执法完整度与拒绝方言。
 */
export async function currentSelection(ctx: Context, agent: Agent): Promise<Selection> {
  // [K3] workspaceRoot 取会话头 cwd、无会话时退回配置根：生效边界跟着会话走，
  // 不是一条写死的目录——换会话就换边界。
  const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
  // 探测只关心"谁在包命令"，danger-full-access 下不包命令，故退回 read-only。
  const mode = policy.mode === 'danger-full-access' ? 'read-only' : policy.mode
  const confiner = ctx.get('sandbox' as never) as unknown as Confiner
  const confined = await confiner.confine(['true'], { mode, workspaceRoot: policy.workspaceRoot })
  return {
    runner: runnerFromArgv(confined.argv),
    program: basename(confined.argv[0] ?? ''),
    argv: confined.argv,
    enforcement: confined.enforcement,
    denialSignatures: confined.denialSignatures,
    sandboxed: isSandboxedArgv(confined.argv),
  }
}

/**
 * 找一条"本机确实不可用"的链，用产品的 `confine()` 走一遍，证明它明确报错。
 *
 * 候选按"最像真实平台链"排序：macOS 上第一条（Linux 两跳链）就会失败；
 * 若本机是 Linux 且 bwrap/Landlock 都可用，第二条 macOS 单跳链（强制探测）失败。
 * @returns 第一条失败链的结构化证据；理论上不可能全部可用，兜底返回 `undefined`。
 */
export async function probeRefusal(): Promise<Refusal | undefined> {
  const candidates: ReadonlyArray<{ label: string; chain: readonly RunnerName[] }> = [
    { label: 'Linux 链 bwrap→landlock（两跳真实探测）', chain: ['bwrap', 'landlock'] },
    { label: 'macOS 链 seatbelt（强制探测）', chain: ['seatbelt', 'seatbelt'] },
    { label: 'Landlock（强制探测）', chain: ['landlock', 'landlock'] },
  ]
  for (const candidate of candidates) {
    const { provider, dispose } = isolatedProvider(candidate.chain)
    try {
      // [K9] 候选全不可用即 fail closed：产品抛 SandboxUnavailableError，
      // 绝不把原 argv 还给调用方——「静默回落到裸执行」这条路不存在。
      await provider.confine(['true'], { mode: 'read-only', workspaceRoot: process.cwd() })
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      return {
        label: candidate.label,
        chain: candidate.chain,
        code: String((failure as { code?: unknown }).code ?? ''),
        name: failure.name,
        message: failure.message,
      }
    } finally {
      await dispose()
    }
  }
  return undefined
}

/** 表格一行：左对齐的中英混排需要按显示宽度补空格（CJK 占两列）。 */
export function displayWidth(text: string): number {
  let width = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    // 只覆盖本表用到的三类宽字符：CJK 统一表意文字、全角标点、以及 ✅/⛔/⏭ 这类
    // 杂项符号与 emoji（终端把它们渲染成两列）。
    width += (
      (code >= 0x1100 && code <= 0x115f)
      || (code >= 0x2600 && code <= 0x27bf)
      || (code >= 0x2b00 && code <= 0x2bff)
      || (code >= 0x2e80 && code <= 0xa4cf)
      || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0x1f300 && code <= 0x1faff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6)
    ) ? 2 : 1
  }
  return width
}

/**
 * 打一张定宽表。
 * @param headers - 表头。
 * @param rows - 每行的单元格。
 * @returns 已对齐的多行文本（不含尾随换行）。
 */
export function renderTable(headers: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  const widths = headers.map((header, column) => Math.max(
    displayWidth(header),
    ...rows.map(row => displayWidth(row[column] ?? '')),
  ))
  const line = (cells: readonly string[]): string => cells
    .map((cell, column) => cell + ' '.repeat(widths[column]! - displayWidth(cell)))
    .join('  ')
    .trimEnd()
  return [line(headers), line(widths.map(width => '─'.repeat(width))), ...rows.map(line)].join('\n')
}
