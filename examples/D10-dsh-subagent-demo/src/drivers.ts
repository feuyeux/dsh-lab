/**
 * 四个外部 subagent driver 的能力探测。
 *
 * 这四个 driver 的 provider 注册本身不启动任何进程；真正的失败发生在第一次
 * `start()`（`@deepseek-ai/dsh-subagent-*` 的 run 层）。本模块把「第一次委派
 * 才会暴露的缺失」提前成一条可断言的前置检查：
 *   - `acp`：`command` 是配置必填项（subagent-acp/src/index.ts），每次运行
 *     spawn 该可执行文件；另外需要 `@agentclientprotocol/sdk` 作为协议客户端。
 *   - `claude-code`：官方 Agent SDK 的平台载荷提供内置 CLI，源码明确不回退
 *     宿主 `claude`（subagent-claude-code/README.zh.md）；凭据仍走 Claude 原生
 *     机制（env 或 `~/.claude/.credentials.json`）。
 *   - `codex`：`codexAppServerArgv()` 固定 `process.execPath + 包内 wrapper +
 *     app-server --stdio`（subagent-codex/src/run.ts），wrapper 由
 *     `@openai/codex/package.json` 的 `bin.codex` 定位；凭据走 env 或
 *     `~/.codex/auth.json`。
 *   - `dsh-sdk`：`@deepseek-ai/dsh` 的 CLI（从 `@deepseek-ai/dsh-sdk-client`
 *     同版本依赖解析）+ stdio JSON-RPC 客户端 + 绝对 `dshHome`
 *     （subagent-dsh-sdk/src/index.ts 的 `resolveConfiguredFile` 与
 *     `isAbsolute(dshHome)` 校验）。
 *
 * 探测只回答「依赖在不在」，不验证凭据有效性、不启动子进程、不发网络请求。
 * 不可用时 `requireExternalDriver()` 抛带错误码的 `DriverCapabilityError`；
 * 调用方不得静默改走 spawn/fork 进程内 provider。
 *
 * @module dsh-lab/d10/drivers
 *
 * 出题意图：把「第一次委派才会暴露的缺失」提前成一条可断言的前置检查——只读
 *   文件系统、PATH、env 与模块解析，不 spawn、不发网络请求；并且让缺失以带错误码
 *   的显式错误出现，绝不静默改走进程内 provider。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K10] 探测提前 ｜ [K11] 探测不抛、要求才抛 ｜ [K12] 绝不回落进程内 provider
 */

import { createRequire } from 'node:module'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

/** 本示例注册的四个外部 driver id（与 patch 里的 providerName 一致）。 */
export type ExternalDriverId = 'acp' | 'claude-code' | 'codex' | 'dsh-sdk'

/** 每个 driver 的 npm 包名；探测从包自己的依赖图解析。 */
const DRIVER_PACKAGE: Readonly<Record<ExternalDriverId, string>> = {
  'acp': '@deepseek-ai/dsh-subagent-acp',
  'claude-code': '@deepseek-ai/dsh-subagent-claude-code',
  'codex': '@deepseek-ai/dsh-subagent-codex',
  'dsh-sdk': '@deepseek-ai/dsh-subagent-dsh-sdk',
}

/** 错误码前缀：D10_ACP_* / D10_CLAUDE_CODE_* / D10_CODEX_* / D10_DSH_SDK_*。 */
const CODE_PREFIX: Readonly<Record<ExternalDriverId, string>> = {
  'acp': 'D10_ACP',
  'claude-code': 'D10_CLAUDE_CODE',
  'codex': 'D10_CODEX',
  'dsh-sdk': 'D10_DSH_SDK',
}

/** 探测可见的副作用面；测试用假实现替换，生产用 {@link systemProbeIo}。 */
export interface ProbeIo {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home: string
  readonly path: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly isFile: (path: string) => boolean
  readonly readJson: (path: string) => unknown
  /** 从 `from`（文件或包目录）按 Node 解析规则解析一个模块/包清单。 */
  readonly resolve: (specifier: string, from: string) => string | undefined
}

/** 一条被检查的能力：`need` 是缺什么，`evidence` 是观测到的事实。 */
export interface DriverDependency {
  readonly name: string
  readonly code: string
  readonly need: string
  readonly satisfied: boolean
  readonly evidence: string
}

/** 一个 driver 的探测结果；`available` 为 false 时 `missing` 非空。 */
export interface DriverProbeReport {
  readonly driver: ExternalDriverId
  readonly endpoint: string
  readonly dependencies: readonly DriverDependency[]
  readonly ready: readonly DriverDependency[]
  readonly missing: readonly DriverDependency[]
  readonly available: boolean
  /** 本示例永不回落到进程内 provider：这是显式契约，不是默认值。 */
  readonly fallback: 'none'
}

/** 探测所需的部署配置；与 cordis.patch.yml 里的实际 config 保持一致。 */
export interface ExternalDriverProbeConfig {
  readonly providerRegistered: boolean
  readonly acp: {
    readonly command: string
    readonly env: Readonly<Record<string, string>>
  }
  readonly dshSdk: {
    readonly home: string
  }
}

/** 能力探测失败：错误码直接指到第一个缺失项。 */
export class DriverCapabilityError extends Error {
  readonly code: string
  readonly driver: ExternalDriverId
  readonly missing: readonly DriverDependency[]

  constructor(report: DriverProbeReport) {
    const first = report.missing[0]
    if (first === undefined) {
      throw new Error(`${report.driver} 没有缺失项，不应构造 DriverCapabilityError`)
    }
    // [K11] 探测不抛、要求才抛：requireExternalDriver() 对第一个缺失项抛
    // DriverCapabilityError，message 里带上错误码、缺失项与观测事实。
    // [K12] 绝不回落进程内 provider：文案末尾这句是显式契约，不是默认值——
    // 调用方不得捕获后改走 getProvider('spawn') 或 ('fork')。
    super(
      `${report.driver} 能力探测失败 [${first.code}]：缺少 ${first.need}（${first.evidence}）；`
      + '不会回落到 spawn/fork in-process provider',
    )
    this.name = 'DriverCapabilityError'
    this.code = first.code
    this.driver = report.driver
    this.missing = report.missing
  }
}

/** 真实环境：进程 env / PATH / 家目录 + Node 模块解析。 */
export function systemProbeIo(): ProbeIo {
  return {
    env: process.env,
    home: homedir(),
    path: process.env.PATH ?? '',
    platform: process.platform,
    arch: process.arch,
    isFile: (path) => {
      try {
        return statSync(path).isFile()
      } catch {
        return false
      }
    },
    readJson: path => JSON.parse(readFileSync(path, 'utf8')) as unknown,
    resolve: (specifier, from) => {
      try {
        return createRequire(from).resolve(specifier)
      } catch {
        return undefined
      }
    },
  }
}

/** 第一个非空环境变量名；用于「多个合法凭据来源」的检查。 */
function firstEnv(io: ProbeIo, names: readonly string[]): string | undefined {
  return names.find(name => (io.env[name] ?? '').trim() !== '')
}

/** 把 `~` 开头的家目录路径缩成 `~/...`，避免输出泄露绝对 home。 */
function displayPath(path: string, io: ProbeIo): string {
  if (path === io.home) return '~'
  if (path.startsWith(`${io.home}/`) || path.startsWith(`${io.home}\\`)) {
    return `~${path.slice(io.home.length)}`
  }
  return path
}

/** 在 PATH 上查找可执行文件；绝对/带分隔符的 command 直接查文件。 */
function findExecutable(command: string, io: ProbeIo): string | undefined {
  if (command.includes('/') || command.includes('\\')) {
    return io.isFile(command) ? command : undefined
  }
  const extensions = io.platform === 'win32'
    ? (io.env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  const separator = io.platform === 'win32' ? ';' : ':'
  for (const directory of io.path.split(separator)) {
    if (directory === '') continue
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`)
      if (io.isFile(candidate)) return candidate
    }
  }
  return undefined
}

/** 读取一个 JSON 对象；坏文件/目录按「不存在」处理。 */
function readJsonRecord(path: string, io: ProbeIo): Record<string, unknown> | undefined {
  try {
    const value = io.readJson(path)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** 从 npm 包清单里读 `bin.<name>` 或字符串形式的 `bin`。 */
function packageBin(manifest: Record<string, unknown> | undefined, name: string): string | undefined {
  const bin = manifest?.['bin']
  if (typeof bin === 'string') return bin
  if (typeof bin === 'object' && bin !== null) {
    const value = (bin as Record<string, unknown>)[name]
    if (typeof value === 'string') return value
  }
  return undefined
}

/** 构造一条检查；`ok` 决定它进入 ready 还是 missing。 */
function dependency(
  ok: boolean,
  name: string,
  code: string,
  need: string,
  evidence: string,
): DriverDependency {
  return { name, code, need, satisfied: ok, evidence }
}

/** Claude Agent SDK 的平台包名候选（Linux musl 是单独一份载荷）。 */
function claudePlatformCandidates(io: ProbeIo): readonly string[] {
  const base = `@anthropic-ai/claude-agent-sdk-${io.platform}-${io.arch}`
  return io.platform === 'linux' ? [base, `${base}-musl`] : [base]
}

/** 解析 Claude 平台载荷包，返回其 package.json 路径。 */
function resolveClaudePayload(sdkEntry: string | undefined, io: ProbeIo): string | undefined {
  if (sdkEntry === undefined) return undefined
  for (const candidate of claudePlatformCandidates(io)) {
    const manifest = io.resolve(`${candidate}/package.json`, sdkEntry)
    if (manifest !== undefined) return manifest
  }
  return undefined
}

/** ACP：command 可执行文件 + 协议客户端。 */
function probeAcp(io: ProbeIo, config: ExternalDriverProbeConfig): {
  endpoint: string
  dependencies: DriverDependency[]
} {
  const driverPackage = DRIVER_PACKAGE.acp
  const manifest = io.resolve(`${driverPackage}/package.json`, import.meta.url)
  const protocol = manifest === undefined
    ? undefined
    : io.resolve('@agentclientprotocol/sdk', manifest)
  const executable = findExecutable(config.acp.command, io)
  return {
    endpoint: `stdio: ${config.acp.command} (ACP)`,
    dependencies: [
      dependency(
        executable !== undefined,
        'command',
        `${CODE_PREFIX.acp}_COMMAND_MISSING`,
        `可执行文件 ${config.acp.command}（ACP 子 agent 启动命令）`,
        executable === undefined
          ? `PATH 上找不到 ${config.acp.command}`
          : `已找到 ${displayPath(executable, io)}`,
      ),
      dependency(
        protocol !== undefined,
        'protocol',
        `${CODE_PREFIX.acp}_PROTOCOL_MISSING`,
        '@agentclientprotocol/sdk（ACP 协议客户端）',
        protocol === undefined ? '无法从 driver 包解析协议客户端' : '协议客户端已解析',
      ),
    ],
  }
}

/** Claude Code：官方 SDK 平台载荷 + 原生凭据。 */
function probeClaudeCode(io: ProbeIo): {
  endpoint: string
  dependencies: DriverDependency[]
} {
  const manifest = io.resolve(`${DRIVER_PACKAGE['claude-code']}/package.json`, import.meta.url)
  const sdkEntry = manifest === undefined
    ? undefined
    : io.resolve('@anthropic-ai/claude-agent-sdk', manifest)
  const payloadManifest = resolveClaudePayload(sdkEntry, io)
  const payload = payloadManifest === undefined
    ? undefined
    : join(dirname(payloadManifest), io.platform === 'win32' ? 'claude.exe' : 'claude')
  const payloadOk = payload !== undefined && io.isFile(payload)

  const envCredential = firstEnv(io, ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  const credentialsFile = join(io.home, '.claude', '.credentials.json')
  const fileCredential = io.isFile(credentialsFile)
  const credential = envCredential ?? (fileCredential ? credentialsFile : undefined)
  return {
    endpoint: 'stdio: Claude Agent SDK 平台载荷内 CLI',
    dependencies: [
      dependency(
        payloadOk,
        'platform-payload',
        `${CODE_PREFIX['claude-code']}_PAYLOAD_MISSING`,
        'Claude Agent SDK 平台载荷（内置 Claude CLI）',
        payloadOk
          ? `平台包已安装（${claudePlatformCandidates(io)[0]}）`
          : '平台载荷缺失；不会回退宿主 claude',
      ),
      dependency(
        credential !== undefined,
        'credential',
        `${CODE_PREFIX['claude-code']}_CREDENTIAL_MISSING`,
        'Claude 凭据（ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN / ~/.claude/.credentials.json）',
        credential === undefined
          ? 'env 无凭据，且 ~/.claude/.credentials.json 不存在'
          : envCredential !== undefined
            ? `${envCredential} 已设置`
            : `${displayPath(credentialsFile, io)} 存在`,
      ),
    ],
  }
}

/** Codex：包内 wrapper（bin.codex）+ 原生凭据。 */
function probeCodex(io: ProbeIo): {
  endpoint: string
  dependencies: DriverDependency[]
} {
  const manifest = io.resolve(`${DRIVER_PACKAGE.codex}/package.json`, import.meta.url)
  const codexManifest = manifest === undefined
    ? undefined
    : io.resolve('@openai/codex/package.json', manifest)
  const codexJson = codexManifest === undefined ? undefined : readJsonRecord(codexManifest, io)
  const bin = packageBin(codexJson, 'codex')
  const wrapper = bin === undefined || codexManifest === undefined
    ? undefined
    : join(dirname(codexManifest), bin)
  const wrapperOk = wrapper !== undefined && io.isFile(wrapper)

  const envCredential = firstEnv(io, ['OPENAI_API_KEY', 'CODEX_API_KEY'])
  const authFile = join(io.home, '.codex', 'auth.json')
  const auth = readJsonRecord(authFile, io)
  const fileCredential = auth !== undefined && Object.keys(auth).length > 0
  const credential = envCredential ?? (fileCredential ? authFile : undefined)
  return {
    endpoint: 'stdio: codex app-server --stdio（包内 wrapper）',
    dependencies: [
      dependency(
        wrapperOk,
        'wrapper',
        `${CODE_PREFIX.codex}_BIN_MISSING`,
        '@openai/codex 包内 wrapper（bin.codex）',
        wrapperOk ? '包内 wrapper 已解析' : '找不到 @openai/codex 的 bin.codex；不会回退宿主 codex',
      ),
      dependency(
        credential !== undefined,
        'credential',
        `${CODE_PREFIX.codex}_CREDENTIAL_MISSING`,
        'Codex 凭据（OPENAI_API_KEY / CODEX_API_KEY / ~/.codex/auth.json 非空）',
        credential === undefined
          ? 'env 无凭据，且 ~/.codex/auth.json 为空或不存在'
          : envCredential !== undefined
            ? `${envCredential} 已设置`
            : `${displayPath(authFile, io)} 非空`,
      ),
    ],
  }
}

/** DSH SDK：同版本 dsh CLI + SDK 客户端 + 绝对 dshHome + 子运行时凭据。 */
function probeDshSdk(io: ProbeIo, config: ExternalDriverProbeConfig): {
  endpoint: string
  dependencies: DriverDependency[]
} {
  const manifest = io.resolve(`${DRIVER_PACKAGE['dsh-sdk']}/package.json`, import.meta.url)
  const client = manifest === undefined
    ? undefined
    : io.resolve('@deepseek-ai/dsh-sdk-client', manifest)
  const dshManifest = client === undefined
    ? undefined
    : io.resolve('@deepseek-ai/dsh/package.json', client)
  const dshJson = dshManifest === undefined ? undefined : readJsonRecord(dshManifest, io)
  const bin = packageBin(dshJson, 'dsh')
  const dshBin = bin === undefined || dshManifest === undefined
    ? undefined
    : join(dirname(dshManifest), bin)
  const binOk = dshBin !== undefined && io.isFile(dshBin)
  const homeOk = isAbsolute(config.dshSdk.home)
  const credential = firstEnv(io, ['DEEPSEEK_API_KEY'])
  return {
    endpoint: 'stdio JSON-RPC: @deepseek-ai/dsh-sdk-client -> dsh',
    dependencies: [
      dependency(
        client !== undefined,
        'sdk-client',
        `${CODE_PREFIX['dsh-sdk']}_PROTOCOL_MISSING`,
        '@deepseek-ai/dsh-sdk-client（stdio JSON-RPC 客户端）',
        client === undefined ? '无法从 driver 包解析 SDK 客户端' : 'SDK 客户端已解析',
      ),
      dependency(
        binOk,
        'dsh-bin',
        `${CODE_PREFIX['dsh-sdk']}_BIN_MISSING`,
        '@deepseek-ai/dsh 的 dsh CLI（bin.dsh）',
        binOk ? 'dsh CLI 已解析' : '找不到 @deepseek-ai/dsh 的 bin.dsh',
      ),
      dependency(
        homeOk,
        'dsh-home',
        `${CODE_PREFIX['dsh-sdk']}_HOME_MISSING`,
        '绝对路径 dshHome（隔离的子运行时 home）',
        homeOk ? 'dshHome 是绝对路径' : `dshHome 不是绝对路径：${config.dshSdk.home}`,
      ),
      dependency(
        credential !== undefined,
        'credential',
        `${CODE_PREFIX['dsh-sdk']}_CREDENTIAL_MISSING`,
        'DEEPSEEK_API_KEY（子运行时 deepseek-official 路由的凭据）',
        credential === undefined ? 'DEEPSEEK_API_KEY 未设置' : 'DEEPSEEK_API_KEY 已设置',
      ),
    ],
  }
}

/**
 * 探测一个外部 driver；永不抛错，缺失项放在 `report.missing`。
 * @param driver - 四个外部 driver 之一。
 * @param config - 与 patch 一致的 provider 注册与部署配置。
 * @param io - 环境/文件/模块解析接缝，默认真实系统。
 * @returns 逐项能力报告。
 */
export function probeExternalDriver(
  driver: ExternalDriverId,
  config: ExternalDriverProbeConfig,
  io: ProbeIo = systemProbeIo(),
): DriverProbeReport {
  // [K10] 探测提前：run 层诊断只说「哪个阶段失败」，说不清缺的是哪个 key；
  // 这里只读文件系统、PATH、env 与模块解析，把「缺什么」提前成可断言的事实。
  const probe = driver === 'acp'
    ? probeAcp(io, config)
    : driver === 'claude-code'
      ? probeClaudeCode(io)
      : driver === 'codex'
        ? probeCodex(io)
        : probeDshSdk(io, config)

  const driverManifest = io.resolve(`${DRIVER_PACKAGE[driver]}/package.json`, import.meta.url)
  const dependencies: DriverDependency[] = [
    dependency(
      config.providerRegistered,
      'provider',
      `${CODE_PREFIX[driver]}_PROVIDER_MISSING`,
      `${driver} provider 注册（ctx.subagents.getProvider）`,
      config.providerRegistered ? 'provider 已在位' : 'provider 未注册',
    ),
    dependency(
      driverManifest !== undefined,
      'package',
      `${CODE_PREFIX[driver]}_PACKAGE_MISSING`,
      `${DRIVER_PACKAGE[driver]} 包`,
      driverManifest === undefined ? `${DRIVER_PACKAGE[driver]} 未安装` : 'driver 包已安装',
    ),
    ...probe.dependencies,
  ]
  const ready = dependencies.filter(item => item.satisfied)
  const missing = dependencies.filter(item => !item.satisfied)
  return {
    driver,
    endpoint: probe.endpoint,
    dependencies,
    ready,
    missing,
    available: missing.length === 0,
    fallback: 'none',
  }
}

/**
 * 能力探测的硬门：不可用即抛 `DriverCapabilityError`，调用方不得捕获后改走
 * 进程内 provider。
 * @param report - {@link probeExternalDriver} 的结果。
 * @returns 同一个 report，便于链式使用。
 * @throws {DriverCapabilityError} 任一必需能力缺失。
 */
export function requireExternalDriver(report: DriverProbeReport): DriverProbeReport {
  if (!report.available) throw new DriverCapabilityError(report)
  return report
}
