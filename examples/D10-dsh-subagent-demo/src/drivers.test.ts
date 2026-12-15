/**
 * drivers.test.ts —— D10 S6 的硬验收：四个外部 driver 的「缺什么 → 明确报错」。
 *
 * 每个用例只替换探测接缝（env / PATH / 文件系统 / 模块解析），不启动任何
 * 外部进程，也不依赖本机是否装了 claude / codex / dsh。断言对着
 * `src/drivers.ts` 的契约：
 *   - 缺 command / 凭据时 `requireExternalDriver()` 抛 `DriverCapabilityError`；
 *   - `error.code` 精确指到 driver 与缺失项，文案含缺失项名字；
 *   - 失败时不回落到 in-process provider（error.message 与 report.fallback 双重断言）；
 *   - 依赖齐备时 `available === true`，成功分支不会调用真实 driver。
 *
 * @module dsh-lab/d10/drivers.test
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import {
  DriverCapabilityError,
  probeExternalDriver,
  requireExternalDriver,
  type ExternalDriverId,
  type ExternalDriverProbeConfig,
  type ProbeIo,
} from './drivers.ts'

const NO_HOME = join(tmpdir(), 'd10-driver-probe-no-home')

/** 一个所有路径都不存在的基线 IO；用例按需覆盖。 */
function baseIo(overrides: Partial<ProbeIo> = {}): ProbeIo {
  return {
    env: {},
    home: NO_HOME,
    path: '',
    platform: 'darwin',
    arch: 'arm64',
    isFile: () => false,
    readJson: () => {
      throw new Error('no JSON in this fixture')
    },
    resolve: () => undefined,
    ...overrides,
  }
}

/** 与 patch 一致的探测配置；`home` 用当前平台的绝对临时路径。 */
function config(overrides: Partial<ExternalDriverProbeConfig> = {}): ExternalDriverProbeConfig {
  return {
    providerRegistered: true,
    acp: { command: 'dsh', env: {} },
    dshSdk: { home: join(tmpdir(), 'd10-sdk-child-home') },
    ...overrides,
  }
}

/** 断言某个 driver 的指定错误码被抛出，且文案指到缺失项。 */
function expectFailure(
  report: ReturnType<typeof probeExternalDriver>,
  code: string,
  needle: RegExp,
): void {
  assert.equal(report.available, false, `${report.driver} 应当不可用`)
  assert.equal(report.fallback, 'none')
  assert.throws(
    () => requireExternalDriver(report),
    (error: unknown) => {
      assert.ok(error instanceof DriverCapabilityError, `应当抛 DriverCapabilityError，实际：${String(error)}`)
      assert.equal(error.code, code)
      assert.match(error.message, needle)
      assert.match(error.message, /in-process/)
      return true
    },
  )
}

test('acp：command 不在 PATH → D10_ACP_COMMAND_MISSING，指名 dsh', () => {
  const io = baseIo({
    resolve: (specifier) => {
      if (specifier === '@deepseek-ai/dsh-subagent-acp/package.json') return '/fake/acp/package.json'
      if (specifier === '@agentclientprotocol/sdk') return '/fake/acp-sdk.js'
      return undefined
    },
  })
  expectFailure(
    probeExternalDriver('acp', config(), io),
    'D10_ACP_COMMAND_MISSING',
    /可执行文件 dsh/,
  )
})

test('claude-code：平台载荷在但无凭据 → D10_CLAUDE_CODE_CREDENTIAL_MISSING', () => {
  const files = new Set([join('/fake/claude/platform', 'claude')])
  const io = baseIo({
    resolve: (specifier) => {
      switch (specifier) {
        case '@deepseek-ai/dsh-subagent-claude-code/package.json':
          return '/fake/claude/package.json'
        case '@anthropic-ai/claude-agent-sdk':
          return '/fake/claude/sdk.mjs'
        case '@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json':
          return '/fake/claude/platform/package.json'
        default:
          return undefined
      }
    },
    isFile: path => files.has(path),
  })
  expectFailure(
    probeExternalDriver('claude-code', config(), io),
    'D10_CLAUDE_CODE_CREDENTIAL_MISSING',
    /ANTHROPIC_API_KEY/,
  )
})

test('codex：包内 wrapper 在但无凭据 → D10_CODEX_CREDENTIAL_MISSING', () => {
  const wrapper = join('/fake/codex/node_modules/@openai/codex', 'bin', 'codex.js')
  const io = baseIo({
    resolve: (specifier) => {
      switch (specifier) {
        case '@deepseek-ai/dsh-subagent-codex/package.json':
          return '/fake/codex/package.json'
        case '@openai/codex/package.json':
          return '/fake/codex/node_modules/@openai/codex/package.json'
        default:
          return undefined
      }
    },
    isFile: path => path === wrapper,
    readJson: path => path.endsWith('package.json') ? { bin: { codex: 'bin/codex.js' } } : {},
  })
  expectFailure(
    probeExternalDriver('codex', config(), io),
    'D10_CODEX_CREDENTIAL_MISSING',
    /OPENAI_API_KEY/,
  )
})

test('dsh-sdk：CLI 与协议客户端在但无 DEEPSEEK_API_KEY → D10_DSH_SDK_CREDENTIAL_MISSING', () => {
  const dshBin = join('/fake/dsh/lib', 'bin.js')
  const io = baseIo({
    resolve: (specifier) => {
      switch (specifier) {
        case '@deepseek-ai/dsh-subagent-dsh-sdk/package.json':
          return '/fake/dsh-sdk/package.json'
        case '@deepseek-ai/dsh-sdk-client':
          return '/fake/dsh-sdk/client/index.js'
        case '@deepseek-ai/dsh/package.json':
          return '/fake/dsh/package.json'
        default:
          return undefined
      }
    },
    isFile: path => path === dshBin,
    readJson: () => ({ bin: { dsh: 'lib/bin.js' } }),
  })
  expectFailure(
    probeExternalDriver('dsh-sdk', config(), io),
    'D10_DSH_SDK_CREDENTIAL_MISSING',
    /DEEPSEEK_API_KEY/,
  )
})

test('依赖齐备时四个 driver 都报 available，成功分支不触发真实调用', () => {
  const cases: ReadonlyArray<{
    readonly driver: ExternalDriverId
    readonly env: Readonly<Record<string, string>>
    readonly io: ProbeIo
  }> = [
    {
      driver: 'acp',
      env: {},
      io: baseIo({
        path: '/fake/bin',
        isFile: path => path === join('/fake/bin', 'dsh'),
        resolve: (specifier) => {
          if (specifier === '@deepseek-ai/dsh-subagent-acp/package.json') return '/fake/acp/package.json'
          if (specifier === '@agentclientprotocol/sdk') return '/fake/acp-sdk.js'
          return undefined
        },
      }),
    },
    {
      driver: 'claude-code',
      env: { ANTHROPIC_API_KEY: 'fixture-key' },
      io: baseIo({
        resolve: (specifier) => {
          switch (specifier) {
            case '@deepseek-ai/dsh-subagent-claude-code/package.json':
              return '/fake/claude/package.json'
            case '@anthropic-ai/claude-agent-sdk':
              return '/fake/claude/sdk.mjs'
            case '@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json':
              return '/fake/claude/platform/package.json'
            default:
              return undefined
          }
        },
        isFile: path => path === join('/fake/claude/platform', 'claude'),
      }),
    },
    {
      driver: 'codex',
      env: { OPENAI_API_KEY: 'fixture-key' },
      io: baseIo({
        resolve: (specifier) => {
          switch (specifier) {
            case '@deepseek-ai/dsh-subagent-codex/package.json':
              return '/fake/codex/package.json'
            case '@openai/codex/package.json':
              return '/fake/codex/node_modules/@openai/codex/package.json'
            default:
              return undefined
          }
        },
        isFile: path => path === join('/fake/codex/node_modules/@openai/codex', 'bin', 'codex.js'),
        readJson: path => path.endsWith('package.json') ? { bin: { codex: 'bin/codex.js' } } : {},
      }),
    },
    {
      driver: 'dsh-sdk',
      env: { DEEPSEEK_API_KEY: 'fixture-key' },
      io: baseIo({
        resolve: (specifier) => {
          switch (specifier) {
            case '@deepseek-ai/dsh-subagent-dsh-sdk/package.json':
              return '/fake/dsh-sdk/package.json'
            case '@deepseek-ai/dsh-sdk-client':
              return '/fake/dsh-sdk/client/index.js'
            case '@deepseek-ai/dsh/package.json':
              return '/fake/dsh/package.json'
            default:
              return undefined
          }
        },
        isFile: path => path === join('/fake/dsh/lib', 'bin.js'),
        readJson: () => ({ bin: { dsh: 'lib/bin.js' } }),
      }),
    },
  ]

  for (const item of cases) {
    const io = { ...item.io, env: item.env }
    const report = probeExternalDriver(item.driver, config(), io)
    assert.equal(report.available, true, `${item.driver} 应当可用，缺：${JSON.stringify(report.missing)}`)
    assert.deepEqual(report.missing, [])
    assert.equal(report.fallback, 'none')
    assert.doesNotThrow(() => requireExternalDriver(report))
  }
})
