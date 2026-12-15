/**
 * scenarios.test.ts —— D09 补场景（TODO §3 的 15 号缺口）的硬验收。
 *
 * 两条验收跑真实装配 + 真实进程，不 mock 任何边界：
 *   验收1 持久终端：同一 PTY 跨多次 send 保留 cwd 与环境变量；一次性 exec 与
 *         新开的 PTY 都看不到（状态属于会话，不属于服务）。
 *   验收2 平台实现：本机选中的 runner 必须落在源码的平台链里；不可用实现的
 *         能力探测失败必须抛 SANDBOX_UNAVAILABLE，而不是静默回落到裸执行。
 *
 * 反向验证过一次变红（三条各自独立失败，不是靠一条断言兜底）：
 *   1. 把 `persisted.cwd` 的期望从 `tmpdir()` 换成工作区 → 验收1 红；
 *   2. 把 `expectPlatformWorked` 的 `expectedEnforcement` 改成 `'partial'` → 验收2 红；
 *   3. 让 `probeRefusal()` 直接 `return undefined` → 验收2 的 fail-closed 断言红。
 *
 * @module dsh-sandbox-demo/scenarios.test
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { displayWidth, isSandboxedArgv, renderTable, runnerFromArgv } from './platform.ts'
import {
  expectPersistentWorked,
  expectPlatformWorked,
  runPersistentTerminal,
  runPlatformDifferences,
} from './scenarios.ts'
import { parseVar, probeTerminalCapability, shellCommands, shellOutput, shellToolOutput } from './terminal.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE_URL = new URL('..', import.meta.url).href
const HOME = resolve(ROOT, '.dsh-home')
process.env.DSH_HOME = HOME
mkdirSync(HOME, { recursive: true })

const ctx = await boot(
  'dsh-sandbox-demo',
  resolve(ROOT, 'cordis.yml'),
  loadOverlayPatches('dsh-sandbox-demo', resolve(ROOT, 'cordis.patch.yml')),
  undefined,
  BASE_URL,
)

const handle = await ctx.agents.create({
  sessionId: SessionId(`sandbox-test-${Date.now().toString(36)}`),
  meta: { cwd: process.cwd() },
})

after(async () => {
  await handle.dispose()
  await ctx.fiber.dispose()
})

test('单元：runnerFromArgv 从 argv 认出四个实现', () => {
  assert.equal(runnerFromArgv(['bwrap', '--ro-bind', '/', '/', '--', 'true']), 'bwrap')
  assert.equal(runnerFromArgv(['/usr/bin/sandbox-exec', '-p', '(version 1)', '--', 'true']), 'seatbelt')
  assert.equal(runnerFromArgv(['/opt/node-addon-system-linux-x64/bin/landlock-run', '--ro', '/', '--', 'true']), 'landlock')
  assert.equal(
    runnerFromArgv(['C:\\Program Files\\nodejs\\node.exe', 'C:\\dsh\\dsh-sandbox-windows-acl\\lib\\runner.js', '--mode', 'read-only']),
    'windows-acl',
  )
  assert.equal(runnerFromArgv(['/bin/bash', '-c', 'true']), 'unknown')
})

test('单元：isSandboxedArgv 识别命令是否被沙箱包壳（vs 裸执行）', () => {
  // 每个 runner 的 profile 参数不同：bwrap 用 --ro-bind，landlock 用 --ro/--rw，
  // seatbelt 用 -p，windows-acl 用 --mode；都还要有 `--` 分隔符。
  assert.equal(isSandboxedArgv(['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--', 'true']), true)
  assert.equal(isSandboxedArgv(['/opt/node-addon-system/bin/landlock-run', '--ro', '/', '--rw', '/tmp', '--', 'true']), true)
  assert.equal(isSandboxedArgv(['/usr/bin/sandbox-exec', '-p', '(version 1)', '--', 'true']), true)
  assert.equal(
    isSandboxedArgv(['node', 'C:\\dsh\\dsh-sandbox-windows-acl\\lib\\runner.js', '--workspace', 'W', '--mode', 'workspace-write', '--', 'true']),
    true,
  )
  // 裸 pwsh / bash：没有 runner 入口，判为裸执行。
  assert.equal(isSandboxedArgv(['pwsh', '-NoProfile', '-Command', 'true']), false)
  assert.equal(isSandboxedArgv(['/bin/bash', '-c', 'true']), false)
  // 有 runner 但缺 profile 参数或 `--` 分隔符（不完整）也不算。
  assert.equal(isSandboxedArgv(['C:\\dsh\\dsh-sandbox-windows-acl\\lib\\runner.js', '--', 'true']), false)
  assert.equal(isSandboxedArgv(['bwrap', '--ro-bind', '/', '/', 'true']), false)
  assert.equal(isSandboxedArgv(['/opt/node-addon-system/bin/landlock-run', '--', 'true']), false)
  assert.equal(isSandboxedArgv(['/usr/bin/sandbox-exec', '--', 'true']), false)
  assert.equal(
    isSandboxedArgv(['node', 'C:\\dsh\\dsh-sandbox-windows-acl\\lib\\runner.js', '--workspace', 'W', '--mode', 'workspace-write', 'true']),
    false,
  )
})

test('单元：shellOutput 剥回显与提示符，shellToolOutput 剥退出标记', () => {
  const viewport = 'pwd -P\n/tmp\ndsh> '
  assert.equal(shellOutput(viewport, 'pwd -P'), '/tmp')
  assert.equal(shellOutput('dsh> ', 'pwd -P'), '')
  assert.equal(shellToolOutput('/tmp\n[exit code: 0]\n'), '/tmp')
  assert.equal(shellToolOutput('boom\n[killed by signal: SIGTERM]'), 'boom')
  assert.equal(parseVar('token=abc'), 'abc')
  assert.equal(parseVar('token=<unset>'), '<unset>')
})

test('单元：shellOutput 剥掉 PSReadLine 重绘残片与 pwsh 启动脚本回显', () => {
  // 下面的 viewport 是 Windows / pwsh 7.7.0 上的实测渲染增量：后端已把 CSI 光标
  // 序列剥掉、把 `\r` 归一成 `\n`，于是 PSReadLine 每次重绘写出的"前缀"首尾相接
  // 成了一整行残片。真实输出必须原样留下——cwd 与变量值都靠它。
  const startupEcho = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
    + '$OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
    + "function prompt { [Console]::Write([char]27 + ']133;D;' + [int]$LASTEXITCODE + [char]7); 'dsh> ' }"
  const cwdCommand = '(Get-Location).Path'
  const cwdPath = 'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe'
  const cwdRedraw = 'dsh> > (Get-Locat(Get-Locati(Get-Locatio(Get-Location> (Get-Location)> (Get-Location).> '
    + '(Get-Location).P(Get-Location).Pa(Get-Location).Pat(Get-Location).Path'
  const cwdViewport = [startupEcho, `dsh> ${startupEcho}`, cwdRedraw, cwdPath, 'dsh> '].join('\n')
  assert.equal(shellOutput(cwdViewport, cwdCommand), cwdPath)

  // 第一条命令被启动过程吞掉时只剩启动脚本回显：必须读成空，而不是把回显当输出。
  assert.equal(shellOutput([startupEcho, `dsh> ${startupEcho}`, 'dsh> '].join('\n'), cwdCommand), '')

  // 变量回读：残片行里夹着提示符片段与命令的完整复现，真输出在它后面一行。
  const varCommand = 'Write-Output "token=$(if ($env:DSH_DEMO_TOKEN) { $env:DSH_DEMO_TOKEN } else { \'<unset>\' })"'
  const varRedraw = `${varCommand.slice(0, 40)}${varCommand}> ${varCommand}${varCommand}`
  assert.equal(
    shellOutput([varRedraw, 'token=kept-across-commands', 'dsh> '].join('\n'), varCommand),
    'token=kept-across-commands',
  )
})

test('单元：命令方言在两平台输出等价形状（不依赖平台分支的执行）', () => {
  const bash = shellCommands('darwin')
  const pwsh = shellCommands('win32')
  assert.equal(bash.tool, 'bash')
  assert.equal(pwsh.tool, 'pwsh')
  assert.match(bash.printVar('DSH_DEMO_TOKEN'), /^echo "token=\$\{DSH_DEMO_TOKEN:-<unset>\}"$/)
  assert.match(pwsh.printVar('DSH_DEMO_TOKEN'), /^Write-Output "token=\$\(/)
  assert.match(bash.cd("/tmp/it's"), /^cd '/)
  // 启动握手的探针命令：两个方言都要能原样打印一段固定文本。
  assert.equal(bash.echo('dsh-handshake-1'), "echo 'dsh-handshake-1'")
  assert.equal(pwsh.echo('dsh-handshake-1'), "Write-Output 'dsh-handshake-1'")
  // 关行内预测只有 pwsh 有；bash 返回 undefined（握手据此跳过这一步）。
  assert.equal(pwsh.quiet(), 'Set-PSReadLineOption -PredictionSource None')
  assert.equal(bash.quiet(), undefined)
})

test('验收1 持久终端：同一 PTY 跨命令保留 cwd 与环境变量，一次性 exec 与新会话都不保留', async () => {
  // PTY 依赖 node-pty 原生模块；运行时没有这条能力时，本测试必须先做能力
  // 探测，再**带原因**跳过（不静默通过），Node 运行时会完整执行断言。
  const capability = await probeTerminalCapability(ctx, handle.agent)
  if (!capability.available) {
    assert.ok((capability.reason ?? '').length > 0, '不可用时必须给出原因')
    console.log(`# 跳过持久终端断言：${capability.reason}`)
    return
  }
  const report = await runPersistentTerminal(ctx, handle.agent)
  expectPersistentWorked(report)
  // 再钉一遍关键事实，避免断言助手本身被改坏时静默通过。
  assert.equal(report.backend, 'shell')
  assert.equal(report.initial.token, '<unset>')
  assert.equal(report.persisted.token, 'kept-across-commands')
  assert.equal(report.oneShot.token, '<unset>')
  assert.equal(report.fresh.token, '<unset>')
  assert.equal(report.remaining, 0)
})

test('验收2 平台实现：本机链判定 + 不可用实现 fail closed', async () => {
  const report = await runPlatformDifferences(ctx, handle.agent)
  expectPlatformWorked(report)
  // 钉死"这是真实探测而非字符串判断"：选中的 argv 必须和实现名对得上。
  assert.ok(report.selected.argv.length > 1, 'confine() 应当返回包装后的 argv')
  assert.equal(report.selected.sandboxed, true, '选中的命令必须被沙箱包壳，而不是裸执行')
  assert.ok(report.selected.denialSignatures.length > 0, '每个 runner 都有自己的拒绝方言')
  assert.deepEqual(report.rows.map(row => row.runner), ['bwrap', 'landlock', 'seatbelt', 'windows-acl'])
  if (process.platform !== 'win32') {
    assert.equal(report.rows.find(row => row.runner === 'windows-acl')?.verdict, 'skipped')
  }
})

test('单元：renderTable 按显示宽度对齐（CJK 记两列）', () => {
  assert.equal(displayWidth('实现'), 4)
  assert.equal(displayWidth('seatbelt'), 8)
  assert.equal(displayWidth('✅ 可用'), 7)
  const table = renderTable(['实现', '平台'], [['seatbelt', 'darwin'], ['windows-acl', 'win32']])
  // 第一列宽 = max('实现'=4, 'seatbelt'=8, 'windows-acl'=11) = 11；第二列 = 6。
  assert.equal(table.split('\n')[0], `实现${' '.repeat(7)}  平台`)
  assert.equal(table.split('\n')[1], `${'─'.repeat(11)}  ${'─'.repeat(6)}`)
  assert.equal(table.split('\n')[3], 'windows-acl  win32')
})
