/**
 * terminal.ts —— 持久终端会话的驱动层（`ctx.terminals` + terminal-bash 后端的真实 API）。
 *
 * 一次性 exec（bash/pwsh 工具）每次都是**新进程**：cwd、环境变量、跑起来的子进程
 * 都活不过这一条命令。持久终端不是"另一个执行器"，而是**同一条交互式 shell 进程**：
 * `ctx.terminals.spawn()` 起一次 PTY，之后每次 `startSend()` 只是往同一个 pid 的
 * stdin 写一行、等它回到受控提示符。cwd 与环境变量因此跨命令保留。
 *
 * 会话归 Agent（owner）所有：读、写、关都要求同一个 Agent——见
 * `terminal/src/index.ts:135`（spawn）、`:224`（startSend）、`:266`（kill）。
 * 后端由 `terminal-bash` 注册，`type` 默认是 `shell`（`terminal-bash/src/config.ts:94`），
 * 交互式 shell 仍走**同一份** sandboxPolicy 的限制（`terminal-bash/src/index.ts:204-217`）。
 *
 * @module dsh-sandbox-demo/terminal
 *
 * 出题意图：把「持久终端」这条缝的真实 API 摊开——spawn 一次、send 多次，
 *   每次 send 只是往同一个 pid 的 stdin 写一行；同时给出一条工程纪律：
 *   原生模块加载成功不等于会话能活，能力探测失败要明确打印而不是假装跑过。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K6] 状态属于会话不属于服务 ｜ [K11] 能力探测先行
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { TerminalSessionId, TerminalSessionService, TerminalWaitReason } from '@deepseek-ai/dsh-terminal'

/** 受控提示符：终端 bash/pwsh 两个方言都由 PROMPT_COMMAND / prompt() 输出同一行。 */
export const CONTROLLED_PROMPT = 'dsh> '

/** 一条已发布、仍活着的 PTY 会话。 */
export interface ShellSession {
  /** 拥有它的 Agent：所有后续操作的授权主体。 */
  readonly owner: Agent
  readonly service: TerminalSessionService
  readonly id: TerminalSessionId
  /** 后端类型（本示例是 terminal-bash 的 `shell`）。 */
  readonly backend: string
  readonly pid: number | undefined
  /** 首次就绪前捕获的输出（本示例是空提示符）。 */
  readonly motd: string
}

/** 一次 send 的结算结果。 */
export interface ShellReply {
  /** 本次写进去的那一行。 */
  readonly command: string
  /** 为什么把控制权交还：`stdin_read` / `inferred_idle` 是就绪，`timeout` / `session_exit` 是失败。 */
  readonly waitReason: TerminalWaitReason
  /** 本操作期间的有界渲染增量（命令回显 + 输出 + 提示符）。 */
  readonly viewport: string
  /** 剥掉回显、重绘残片与提示符之后，命令自己的输出。 */
  readonly output: string
}

/**
 * 起一个持久 shell 会话。
 * @param ctx - 已装配 `terminals` 服务的上下文。
 * @param agent - 会话 owner，必须是在册 Agent。
 * @param name - owner 内的会话名（重名会被注册表拒绝，见 `DUPLICATE_NAME`）。
 * @returns 已发布的会话句柄。
 */
export async function openShell(ctx: Context, agent: Agent, name: string): Promise<ShellSession> {
  const service = ctx.terminals
  const backend = service.listBackends()[0]
  if (backend === undefined) {
    throw new Error('没有注册任何 PTY 后端：cordis.patch.yml 里缺 terminal-bash 行')
  }
  // [K6] 状态属于会话不属于服务：spawn 一次起一条 PTY 进程，之后每次 send
  // 只是往同一个 pid 写一行——cwd 与环境变量因此跨命令保留。
  const spawned = await service.spawn(agent, { type: backend, name })
  return { owner: agent, service, id: spawned.sessionId, backend, pid: spawned.pid, motd: spawned.motd }
}

/**
 * 往同一条 shell 进程写一行并等它回到提示符。
 * @param ctx - 装配了 `terminals` 的上下文。
 * @param session - 目标会话。
 * @param command - 要执行的命令行。
 * @returns 结算原因、渲染增量与剥好的输出。
 */
export async function sendLine(ctx: Context, session: ShellSession, command: string): Promise<ShellReply> {
  // 新会话的第一条命令可能落在"shell 已经显示在读 stdin、但 PSReadLine 还没接管"
  // 的窗口里：整行连同它的输出一起消失，viewport 只剩启动脚本回显（实测 3 个新
  // 会话里 1 个如此）。所以每条会话先做一次有界往返确认，再信任后续的 send。
  if (!roundTripped.has(session)) await confirmRoundTrip(ctx, session)
  return writeLine(ctx, session, command)
}

/** 已经确认过真实往返的会话。状态跟着会话对象走，不跟着服务走。 */
const roundTripped = new WeakSet<ShellSession>()

/** 每条会话写过的命令行（只留最近几行）。剥离回显时要知道这些文本可能出现。 */
const sentLines = new WeakMap<ShellSession, string[]>()

/** 记住的已写行数上限。 */
const SENT_HISTORY = 8

/** 启动握手的尝试次数上限。 */
const HANDSHAKE_ATTEMPTS = 5

/** 两次握手之间的等待（milliseconds）。 */
const HANDSHAKE_RETRY_MS = 50

/** 单次写一行并等提示符；握手自己要用它，所以不做握手（避免递归）。 */
async function writeLine(ctx: Context, session: ShellSession, command: string): Promise<ShellReply> {
  // 回显是异步落地的：上一条命令的整段回显可能出现在**下一次** send 的窗口开头。
  // 所以把之前写过的行一并交给剥离器——只有驱动知道自己往 stdin 写过什么。
  const earlier = sentLines.get(session) ?? []
  sentLines.set(session, [...earlier, command].slice(-SENT_HISTORY))
  const operation = ctx.terminals.startSend(session.owner, session.id, { text: command, submit: true })
  const result = await operation.done
  return {
    command,
    waitReason: result.waitReason,
    viewport: result.viewport,
    output: shellOutput(result.viewport, command, earlier),
  }
}

/** 等待若干毫秒。 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 有界往返握手：把交互式渲染器调安静，再发一条只为取回显的命令，确认输出真的回来了。
 *
 * 为什么需要它：`spawn()` 的就绪证据是 stdin 上的读等待，而"pwsh 在读 stdin"不等于
 * "PSReadLine 已经在读"——启动脚本那一段还没走完时写进去的行会被启动过程吞掉，
 * 输出既不回显也不进后续的渲染增量（丢进 scrollback 就再也不出现）。一次没回来就
 * 重发，最多 {@link HANDSHAKE_ATTEMPTS} 次；仍然失败就明确报错，不把"命令没跑"
 * 当成"命令输出了空"。
 * @param ctx - 装配了 `terminals` 的上下文。
 * @param session - 刚起来的会话。
 */
async function confirmRoundTrip(ctx: Context, session: ShellSession): Promise<void> {
  const commands = shellCommands()
  // 交互式渲染器的行内历史预测会把这行的预测文本、以及擦除留下的空格，一起掺进
  // 渲染增量（实测 `…(Get-Locatio     Write-Output "loc…`，混合片段不属于任何一条
  // 命令，按前缀链拼不出来）。驱动只要命令自己的输出，所以在握手时把它关掉——这项
  // 设置跟着会话走，不影响别的进程。
  const quiet = commands.quiet()
  if (quiet !== undefined) {
    expectReady(await writeLine(ctx, session, quiet))
  }
  // 探针命令按本平台方言生成：会话方言与 `cordis.patch.yml` 的 shellDialect 同源
  // （两处都是 `process.platform === 'win32' ? 'pwsh' : 'bash'`）。
  const base = `dsh-handshake-${Date.now().toString(36)}`
  // 判定是**等值**而不是"包含"，标记也**每轮唯一**：回显落到哪个窗口是异步的，上一轮
  // 的标记输出可能晚一步才出现，那时"包含"会让这一轮提前算通过，而真正的下一条命令
  // 的输出还排在 PTY 里没落地（实测：cwd 读数变成握手标记本身）。等值 + 唯一标记把
  // 语义收紧成"本次窗口里只剩这一条命令的标记输出"——只有回显全部落地了才可能成立。
  let command = commands.echo(base)
  for (let attempt = 1; attempt <= HANDSHAKE_ATTEMPTS; attempt += 1) {
    const marker = `${base}-${attempt}`
    command = commands.echo(marker)
    const reply = await writeLine(ctx, session, command)
    expectReady(reply)
    if (reply.output.trim() === marker) {
      roundTripped.add(session)
      return
    }
    if (attempt < HANDSHAKE_ATTEMPTS) await delay(HANDSHAKE_RETRY_MS)
  }
  throw new Error(
    `PTY 启动握手失败：连发 ${HANDSHAKE_ATTEMPTS} 次都没取回输出（命令=${JSON.stringify(command)}）`,
  )
}

/**
 * 就绪断言：`timeout` 表示 shell 没在时限内回到提示符，`session_exit` 表示进程没了。
 * @param reply - 一次 send 的结果。
 */
export function expectReady(reply: ShellReply): void {
  if (reply.waitReason === 'timeout' || reply.waitReason === 'session_exit') {
    throw new Error(`PTY send 未就绪：waitReason=${reply.waitReason}，命令=${JSON.stringify(reply.command)}`)
  }
}

/** PTY 后端在本运行时是否可用。 */
export interface TerminalCapability {
  readonly available: boolean
  /** 可用时的后端类型。 */
  readonly backend?: string
  /** 不可用时的原因（错误名 + code + 首行信息）。 */
  readonly reason?: string
}

/**
 * 能力探测：真的起一个 PTY、发一条命令、读回 cwd，再关掉。
 *
 * 为什么需要它：`terminal-bash` 的会话建立在 `subprocess` 的 PTY 原语上
 * （`node-pty` 原生模块）。原生模块在某个运行时里加载成功**不等于** PTY 能活：
 * 本机实测 Bun 1.4.5 下 node-pty 的子进程在就绪前收到 SIGHUP（`STARTUP_EXITED`），
 * Node 下正常。探测失败时调用方必须**明确打印原因**并跳过跨命令断言，
 * 而不是把"没跑"当成"跑过了"。
 * @param ctx - 装配了 `terminals` 的上下文。
 * @param agent - 会话 owner。
 * @returns 可用性判定。
 */
export async function probeTerminalCapability(ctx: Context, agent: Agent): Promise<TerminalCapability> {
  let session: ShellSession | undefined
  try {
    // [K11] 能力探测先行：真起一个 PTY、发一条命令、读回 cwd、再关掉。
    // 原生模块在某个运行时里加载成功**不等于**会话能活，探测失败必须明确
    // 打印原因并跳过跨命令断言，不把「没跑」记成「跑过了」。
    session = await openShell(ctx, agent, `probe-${Date.now().toString(36)}`)
    const command = shellCommands().cwd()
    const reply = await sendLine(ctx, session, command)
    expectReady(reply)
    if (reply.output.length === 0) {
      throw new Error('PTY 已就绪但 cwd 输出为空')
    }
    return { available: true, backend: session.backend }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    const code = (failure as { code?: unknown }).code
    const firstLine = failure.message.split('\n')[0] ?? ''
    return {
      available: false,
      reason: `${failure.name}${typeof code === 'string' ? `[${code}]` : ''}：${firstLine}`,
    }
  } finally {
    if (session !== undefined) {
      try {
        await ctx.terminals.kill(agent, session.id, '能力探测结束')
      } catch {
        // 探测已经在失败路径上：关闭失败不掩盖原始原因。
      }
    }
  }
}

/**
 * 受控提示符的片段。PSReadLine 重绘时会把提示符重画到行中间，行首也可能叠好几段
 * （实测 `dsh> > (Get-Location).Path`）。
 */
const PROMPT_FRAGMENTS: readonly string[] = [CONTROLLED_PROMPT, '> ']

/**
 * pwsh 启动脚本的回显。
 *
 * `terminal-bash` 在 pwsh 方言下把「钉 UTF-8 + 装 prompt 函数」当成一行源码写进
 * stdin（`terminal-bash/src/index.ts:96-97` 的 `PWSH_PROMPT_SETUP` 前接
 * `ENCODING_PREAMBLE`，在 `:138` 提交），交互式 pwsh 会把收到的源码整行回显出来。
 * 它既不是本次命令的输入，也不是本次命令的输出。
 */
const PWSH_STARTUP_ECHO =
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
  + '$OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
  + "function prompt { [Console]::Write([char]27 + ']133;D;' + [int]$LASTEXITCODE + [char]7); 'dsh> ' }"

/** 去掉行首叠着的受控提示符片段（`dsh> > ` / `> ` / 空）。 */
function stripPromptPrefixes(line: string): string {
  let rest = line
  for (;;) {
    const fragment = PROMPT_FRAGMENTS.find(candidate => rest.startsWith(candidate))
    if (fragment === undefined) return rest
    rest = rest.slice(fragment.length)
  }
}

/**
 * 这一行是不是「回显 / 重绘残片」。两条判据同时成立才算：
 *   1. 整行能被切成一串**已知文本的前缀**（已知文本 = 本次命令行、启动脚本、本会话
 *      更早写过的行）与提示符片段的拼接——PSReadLine 每重绘一次写一遍"到目前为止
 *      的前缀"，后端把 CSI 光标序列剥掉之后这些前缀就首尾相接成一行；
 *   2. 行尾是某个已知文本的**完整**形态（最后一次重绘总是画到最后一个字符）。
 *
 * 不满足这两条的行一律保留。真实输出（路径、变量值）既拼不出这种切分，也没有
 * 这种行尾——黑名单式噪声规则之外，这里是唯一会丢行的地方，所以判据要能说出来。
 * @param line - 已剥掉行首提示符的一行。
 * @param sources - 本次渲染增量里可能被重绘的已知文本。
 */
function isRedrawResidue(line: string, sources: readonly string[]): boolean {
  if (!sources.some(source => line.endsWith(source))) return false
  const tokens = [...PROMPT_FRAGMENTS, ...sources]
  // reachable[i] = 前 i 个字符能拼出来；转移是"从这里起吃某个 token 的一段前缀"。
  const reachable = new Array<boolean>(line.length + 1).fill(false)
  reachable[0] = true
  for (let start = 0; start < line.length; start += 1) {
    if (!reachable[start]) continue
    for (const token of tokens) {
      const limit = Math.min(token.length, line.length - start)
      for (let length = 1; length <= limit; length += 1) {
        if (line[start + length - 1] !== token[length - 1]) break
        reachable[start + length] = true
      }
    }
  }
  return reachable[line.length]
}

/**
 * 从渲染增量里剥掉 PTY 回显、重绘残片与受控提示符，只留命令自己的输出。
 *
 * 为什么按行判定，而不是"丢首行、丢末行"：交互式 pwsh 在 PSReadLine 下每敲一个
 * 字符就重绘一次，后端剥掉 CSI 光标序列、把 `\r` 归一成 `\n` 之后（
 * `terminal-bash/src/sanitize.ts:186-188`），那些重绘会拼成**一整行**残片
 * （实测 `dsh> > (Get-Locat(Get-Locati(Get-Location> (Get-Location).Path`），
 * 行数不固定，残片也不止一行。真实输出必须原样留下，否则 `cwd=` 之类的读数
 * 会变成残片里的一段，看起来"跑过了"。
 * @param viewport - 渲染增量。
 * @param command - 本次写入的命令行。
 * @param earlier - 这条会话更早写过的命令行（它们的回显可能落在本次窗口开头）。
 * @returns 去掉回显、残片与提示符后的输出（已 trim）。
 */
export function shellOutput(viewport: string, command: string, earlier: readonly string[] = []): string {
  // 已知文本 = 本次命令行 + 启动脚本 + 本会话写过更早的行：只有驱动知道自己往
  // stdin 写过什么，判断"这一行是回显"只能靠这份清单，不能靠猜。
  const sources = [command, PWSH_STARTUP_ECHO, ...earlier]
  const kept: string[] = []
  // 后端已经把 `\r\n` / `\r` 归一成 `\n`；这里仍按三种换行切——换行符比行内残片
  // 可信，宁可多切一行，也不把两段拼成一段。纯空白行按噪声丢弃：重绘会留下空行，
  // 而本示例的每条命令都只有一行输出。
  for (const line of viewport.split(/\r\n|\r|\n/)) {
    const bare = stripPromptPrefixes(line)
    if (bare.trim() === '') continue
    if (isRedrawResidue(bare, sources)) continue
    kept.push(bare)
  }
  return kept.join('\n').trim()
}

/**
 * 剥掉一次性 shell 工具结果里的退出标记（`[exit code: N]` / `[killed by signal: X]`）。
 * 标记格式由 shell 接缝拥有（`shell/src/render.ts` 的 `parseExitStatus`），工具层
 * 原样把它附在正文末尾。
 * @param content - 工具结果正文。
 * @returns 纯输出（已 trim）。
 */
export function shellToolOutput(content: string): string {
  return content
    .split('\n')
    .filter(line => !/^\[(?:exit code: \d+|killed by signal: \S+)\]$/.test(line.trim()))
    .join('\n')
    .trim()
}

/** 命令方言：bash 与 pwsh 在 cd / 环境变量 / 打印上的写法不同，语义一致。 */
export interface ShellCommands {
  /** 一次性 exec 的工具名（bash 或 pwsh）。 */
  readonly tool: string
  /** 打印物理 cwd。 */
  cwd(): string
  /** 切到某个绝对目录。 */
  cd(directory: string): string
  /** 设置环境变量。 */
  exportVar(name: string, value: string): string
  /** 打印 `token=<值或 <unset>>`，两个方言输出同形。 */
  printVar(name: string): string
  /** 原样打印一段固定文本（启动握手用它确认往返通了）。 */
  echo(text: string): string
  /** 让交互式渲染器安静（关掉会污染渲染增量的行内预测）；没有这项开关时返回 undefined。 */
  quiet(): string | undefined
}

/** 单引号安全包裹（两个方言都把单引号字符串当字面量）。 */
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * 选本平台的一次性工具与命令方言。
 * @param platform - 平台标识，默认 `process.platform`（测试可注入）。
 * @returns 该平台的命令方言。
 */
export function shellCommands(platform: string = process.platform): ShellCommands {
  if (platform === 'win32') {
    return {
      tool: 'pwsh',
      cwd: () => '(Get-Location).Path',
      cd: directory => `Set-Location -LiteralPath ${quote(directory)}`,
      exportVar: (name, value) => `$env:${name} = ${quote(value)}`,
      printVar: name => `Write-Output "token=$(if ($env:${name}) { $env:${name} } else { '<unset>' })"`,
      echo: text => `Write-Output ${quote(text)}`,
      quiet: () => 'Set-PSReadLineOption -PredictionSource None',
    }
  }
  return {
    tool: 'bash',
    cwd: () => 'pwd -P',
    cd: directory => `cd ${quote(directory)}`,
    exportVar: (name, value) => `export ${name}=${quote(value)}`,
    printVar: name => `echo "token=\${${name}:-<unset>}"`,
    echo: text => `echo ${quote(text)}`,
    // bash 的 readline 不往 stdout 画预测，没有要关的东西。
    quiet: () => undefined,
  }
}

/**
 * 解析 `printVar` 的输出。
 * @param output - 命令输出。
 * @returns 变量值，未设置时为 `<unset>`。
 */
export function parseVar(output: string): string {
  const line = output.split('\n').at(-1) ?? ''
  const value = line.startsWith('token=') ? line.slice('token='.length) : line
  return value.trim()
}
