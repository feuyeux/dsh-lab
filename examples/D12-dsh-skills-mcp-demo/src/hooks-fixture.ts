/**
 * hooks-fixture.ts —— 给 `@deepseek-ai/dsh-hooks-claude-code` 造一份 CC 原样的 hooks.json。
 *
 * 为什么是**运行时生成**而不是提交一份静态 JSON：Claude Code 的 hook 是一条
 * **命令行**，`hooks.json` 里只能写字符串。dsh 的双运行时要求这条命令用「当前正在
 * 跑代码的那个解释器」（Node 下是 node、Bun 下是 bun），而静态文件写不死一个随
 * 运行时变化的绝对路径。所以示例在 `boot()` **之前**把 `process.execPath` 与脚本
 * 绝对路径拼进命令字符串——这与 CC 用户在自己 `settings.json` 里写绝对路径是同一
 * 件事，只是本示例把它自动化了。
 *
 * 生成物与见证物都落在 `hooks/`，由 `.gitignore` 挡住（fixture 不是工程源码）。
 *
 * 出题意图：让学习者看到「CC 的 hooks.json 不用改就能跑」的前提是什么——命令是
 *   一行命令行，路径必须带当前运行时的 process.execPath，所以只能运行时生成。
 * 知识点锚点：[K8]（编号见 README「0 知识点清单」）
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 生成的三件套路径。 */
export interface HooksFixturePaths {
  /** `hooks/hooks.json`：交给 hooks-claude-code 的 configPath。 */
  readonly configPath: string
  /** `hooks/hook-witness.jsonl`：每个 hook 进程落一行「我收到了什么」。 */
  readonly witnessPath: string
  /** `hooks/pre-tool-policy.mjs`：CC 原样的 command hook。 */
  readonly scriptPath: string
}

/** hook 见证记录：模式 + 进程号 + stdin 上的原始 JSON。 */
export interface HookWitness {
  /** `allow` / `guard`，来自命令行参数。 */
  readonly mode: string
  /** hook 子进程 pid（证明它真的是另一个进程，不是同进程回调）。 */
  readonly pid: number
  /** CC hook 的 stdin 载荷（session_id / hook_event_name / tool_name / tool_input / cwd）。 */
  readonly payload: Record<string, unknown>
}

/**
 * 在 `root/hooks/` 下生成 hooks.json，并清掉上一次运行的见证文件。
 *
 * 两个 matcher 组都命中 `mcp__echo__echo`：一个恒 allow、一个按载荷 guard。
 * 同一拦截点命中多个 hook 时由 `mergeHookOutputs` 归并，deny > ask > allow——
 * 放行组压不过拦截组，这就是「最严者胜」。
 * @param root - 工程根目录（hooks/ 的父目录）。
 * @param execPath - 当前运行时的可执行文件（`process.execPath`）。
 * @returns 生成的三件套绝对路径。
 */
export function writeHooksFixture(root: string, execPath: string): HooksFixturePaths {
  const dir = join(root, 'hooks')
  const configPath = join(dir, 'hooks.json')
  // [K8] 见证文件：hook 的输入只活在子进程 stdin 上，父进程看不见——脚本自己
  // 往这里落一行「我收到了什么」，场景代码按调用前后取差集才算得出见证。
  const witnessPath = join(dir, 'hook-witness.jsonl')
  const scriptPath = join(dir, 'pre-tool-policy.mjs')
  mkdirSync(dir, { recursive: true })
  rmSync(witnessPath, { force: true })

  // hook 命令是**交给 ctx.shell 的一行命令行**，所以写法必须跟着 shell 方言走：
  // POSIX shell 里 `"exe" "script" arg` 就是直接调用；PowerShell 会把行首的带引号
  // 路径当成字符串表达式，后面再接一个字符串就是语法错误（ParserError，进程根本没起来，
  // 退出码 1 又被 hook 协议判成「不表态」——静默空转）。PowerShell 里要显式用调用
  // 运算符 `&` 才是「执行这个可执行文件」。
  const command = (mode: string): string => process.platform === 'win32'
    ? `& "${execPath}" "${scriptPath}" ${mode}`
    : `"${execPath}" "${scriptPath}" ${mode}`
  const config = {
    hooks: {
      PreToolUse: [
        { matcher: 'mcp__echo__echo', hooks: [{ type: 'command', command: command('allow'), timeout: 20 }] },
        { matcher: 'mcp__echo__echo', hooks: [{ type: 'command', command: command('guard'), timeout: 20 }] },
      ],
    },
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8')
  return { configPath, witnessPath, scriptPath }
}

/**
 * 读回 hook 的见证记录（每次 hook 进程一行 JSON）。
 * @param witnessPath - {@link writeHooksFixture} 返回的见证文件路径。
 * @returns 解析成功的记录；文件不存在时为空数组。
 */
export function readHookWitness(witnessPath: string): HookWitness[] {
  let raw: string
  try {
    raw = readFileSync(witnessPath, 'utf8')
  } catch {
    return []
  }
  const records: HookWitness[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as Partial<HookWitness>
      if (typeof parsed.mode === 'string' && typeof parsed.pid === 'number' && typeof parsed.payload === 'object') {
        records.push({ mode: parsed.mode, pid: parsed.pid, payload: parsed.payload as Record<string, unknown> })
      }
    } catch {
      // 半行（进程被杀）不是证据，跳过。
    }
  }
  return records
}
