/**
 * d12-extensions.test.ts —— S5/S6/S7/S8 四处新增机制的**机制级**断言。
 *
 * 主脚本 `src/index.ts` 跑的是整棵树（boot + 真子进程 + 内存 ACP 管道），适合看
 * 输出；这里只钉住「少了一个行为就会红」的那几条：CC hook 的 stdin/exit/stdout
 * 契约、NDJSON 增量切行、JSON-RPC 的 id 配对与错误归一、以及「最严者胜」的合并
 * 规则。反向验证过一次：把 guard 的 deny 改回 allow，第 2 条测试立刻红。
 *
 * 都不需要网络、不需要 key、不 boot 整棵树；hook 子进程用的是当前运行时
 * （`node --import tsx/esm` 下是 node，`bun test` 下是 bun），所以双运行时都覆盖到。
 *
 * 出题意图：给四处最容易悄悄退化的机制钉上「少一个行为就红」的断言——hook 契约、
 *   NDJSON 切行、JSON-RPC 配对、最严者胜的合并规则。
 * 知识点锚点：[K8] [K9] [K11] [K12]（编号见 README「0 知识点清单」）
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { mergeHookOutputs } from '@deepseek-ai/dsh-hook-protocol'
import { pluginEntryId } from '@deepseek-ai/dsh-host-plugin-inventory'
import type { PluginInventorySnapshot } from '@deepseek-ai/dsh-host-plugin-inventory'
import { AcpClient, createAcpLink, LineDecoder, JsonRpcError } from '../acp-transport.ts'
import { readHookWitness, writeHooksFixture } from '../hooks-fixture.ts'
import { countByPhase, formatInventoryRow, installedVersion, toInventoryRows } from '../plugin-inventory.ts'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const HOOK_SCRIPT = join(ROOT, 'hooks', 'pre-tool-policy.mjs')

/** 每次测试一个临时目录，互不干扰。 */
function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `d12-${label}-`))
}

/** 跑一次 hook 脚本，喂 stdin，收 stdout/stderr/exitCode。 */
function runHook(mode: string, payload: unknown, witnessPath: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT, mode], {
      env: { ...process.env, D12_HOOK_WITNESS: witnessPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify(payload) + '\n')
  })
}

test('hooks：writeHooksFixture 生成两个 PreToolUse matcher 组，命令带当前运行时', () => {
  const dir = tempDir('fixture')
  /** 传给 fixture 的假解释器路径：只验命令行怎么拼，不验真解释器。 */
  const FAKE_EXEC = '/fake/execPath'
  try {
    const paths = writeHooksFixture(dir, FAKE_EXEC)
    const config = JSON.parse(readFileSync(paths.configPath, 'utf8')) as {
      hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] }
    }
    const groups = config.hooks.PreToolUse
    assert.equal(groups.length, 2, '两个 matcher 组（allow + guard）')
    assert.deepEqual(groups.map(group => group.matcher), ['mcp__echo__echo', 'mcp__echo__echo'])
    assert.deepEqual(
      groups.map(group => (group.hooks[0]?.command ?? '').trim().split(/\s+/).at(-1)),
      ['allow', 'guard'],
      '组尾的模式参数决定同一份脚本的两条策略',
    )
    // 命令必须是「当前运行时 + 脚本绝对路径」：静态 JSON 写不死这一条。
    // 首段形态跟着 shell 方言走，不能两边都放过：POSIX 上直接以引号路径开头就是调用；
    // PowerShell 上同样的写法是两个字符串表达式（ParserError，进程根本没起来，退出码 1
    // 又被 hook 协议判成「不表态」＝静默空转），必须前置调用运算符 `&`。
    const callPrefix = process.platform === 'win32'
      ? `& "${FAKE_EXEC}" "${paths.scriptPath}" `
      : `"${FAKE_EXEC}" "${paths.scriptPath}" `
    assert.ok(
      groups[0]?.hooks[0]?.command.startsWith(callPrefix),
      `命令行首段必须是「当前运行时 + 脚本绝对路径」，实际：${groups[0]?.hooks[0]?.command ?? ''}`,
    )
    assert.ok(groups[0]?.hooks[0]?.command.includes(paths.scriptPath))
    assert.ok(paths.scriptPath.endsWith('pre-tool-policy.mjs'))
    assert.ok(paths.witnessPath.endsWith('hook-witness.jsonl'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hooks：guard 模式按 stdin 载荷 deny，放行时不表态', async () => {
  const dir = tempDir('run')
  const witness = join(dir, 'witness.jsonl')
  try {
    const blocked = await runHook('guard', { hook_event_name: 'PreToolUse', tool_name: 'mcp__echo__echo', tool_input: { text: 'HOOK-DENY-ME' } }, witness)
    assert.equal(blocked.code, 0, `结构化决定走 exit 0 + stdout JSON，不是 exit 2；stderr=${blocked.stderr}`)
    const output = JSON.parse(blocked.stdout.trim()) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } }
    assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse')
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /BLOCKED-BY-GUARD-HOOK/)

    // 同样的脚本、普通文本：不写 stdout、exit 0 = 不表态（既不拦也不放行）。
    const passed = await runHook('guard', { hook_event_name: 'PreToolUse', tool_name: 'mcp__echo__echo', tool_input: { text: '你好' } }, witness)
    assert.equal(passed.code, 0)
    assert.equal(passed.stdout.trim(), '')

    // allow 组：一律放行。
    const allowed = await runHook('allow', { hook_event_name: 'PreToolUse', tool_input: {} }, witness)
    assert.equal(JSON.parse(allowed.stdout.trim()).hookSpecificOutput.permissionDecision, 'allow')

    const records = readHookWitness(witness)
    assert.equal(records.length, 3, '每次运行落一行见证')
    assert.deepEqual(records.map(record => record.mode), ['guard', 'guard', 'allow'])
    assert.ok(records.every(record => typeof record.pid === 'number' && record.pid > 0), '见证里记的是子进程 pid')
    assert.equal(records[0]?.payload.tool_input !== undefined, true, '见证保住了 hook 的输入')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hooks：readHookWitness 忽略半行与坏 JSON', () => {
  const dir = tempDir('witness')
  try {
    const path = join(dir, 'witness.jsonl')
    writeFileSync(path, [
      JSON.stringify({ mode: 'guard', pid: 11, payload: { tool_name: 'x' } }),
      'not json',
      JSON.stringify({ mode: 'allow', pid: 12 }),
      JSON.stringify({ mode: 'guard', pid: 13, payload: { tool_name: 'y' } }),
    ].join('\n'))
    const records = readHookWitness(path)
    assert.equal(records.length, 2, '坏 JSON 与非记录行都不算证据')
    assert.deepEqual(records.map(record => record.pid), [11, 13])
    assert.deepEqual(readHookWitness(join(dir, 'absent.jsonl')), [], '文件不存在时是空数组，不是异常')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hook-protocol：allow + deny 合并为 deny（deny > ask > allow）', () => {
  const merged = mergeHookOutputs([
    { exitCode: 0, stdout: '{"allow"}', stderr: '', decision: 'allow' },
    { exitCode: 0, stdout: '{"deny"}', stderr: '', decision: 'deny', reason: 'BLOCKED-BY-GUARD-HOOK' },
  ])
  assert.equal(merged.decision, 'deny')
  assert.equal(merged.reason, 'BLOCKED-BY-GUARD-HOOK')
  assert.equal(merged.stop, false)
  // 只有 deny 的 reason 留下：被压过的 allow 不解释自己。
  const ask = mergeHookOutputs([{ exitCode: 0, stdout: '', stderr: '', decision: 'ask', reason: 'confirm?' }])
  assert.equal(ask.decision, 'ask')
  assert.equal(mergeHookOutputs([]).decision, 'none', '没有 hook 命中时是中性结论')
})

test('acp：LineDecoder 跨 chunk 还原被切断的 NDJSON 行', () => {
  const encoder = new TextEncoder()
  const decoder = new LineDecoder()
  const line1 = '{"jsonrpc":"2.0","id":1,"result":{"a":"中"}}'
  const line2 = '{"jsonrpc":"2.0","id":2,"result":{}}'
  const bytes = encoder.encode(line1 + '\n' + line2 + '\n')
  // 故意在 UTF-8 多字节字符中间切断：只有 stream:true 的解码能把「中」拼回来。
  const cut = bytes.indexOf(0xe4) + 1
  assert.deepEqual(decoder.push(bytes.subarray(0, cut)), [], '半行不交付')
  const rest = decoder.push(bytes.subarray(cut))
  assert.equal(rest.length, 2, '一次读取凑齐两行')
  assert.deepEqual(JSON.parse(rest[0] as string), JSON.parse(line1))
  assert.deepEqual(JSON.parse(rest[1] as string), JSON.parse(line2))
  assert.equal(decoder.flush(), '', '缓冲区已空')

  const trailing = new LineDecoder()
  trailing.push(encoder.encode('{"id":3}'))
  assert.equal(trailing.flush(), '{"id":3}', 'EOF 前的残帧由 flush 交付')
})

test('acp：AcpClient 按 id 对响应，error 归一成 JsonRpcError', async () => {
  const link = createAcpLink()
  // 服务端一侧直接答：id=1 成功、id=2 失败——验证的是客户端，不是 dsh-acp。
  const server = link.stream.readable.getReader()
  const reply = link.stream.writable.getWriter()
  void (async () => {
    while (true) {
      const { value, done } = await server.read()
      if (done) break
      const id = value.id as number
      const method = value.method as string
      if (method === 'echo') await reply.write({ jsonrpc: '2.0', id, result: { ok: true, method } })
      else await reply.write({ jsonrpc: '2.0', id, error: { code: -32601, message: '"Method not found": ' + method } })
    }
  })()

  const success = await link.client.request('echo', { hello: 1 })
  assert.deepEqual(success, { ok: true, method: 'echo' })

  await assert.rejects(
    () => link.client.request('nope', {}),
    (error: unknown) => error instanceof JsonRpcError && error.code === -32601,
  )
  await link.client.close()
  await reply.close()
})

test('plugin-inventory：installedVersion 解析直接依赖与子路径插件', () => {
  const pinned = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }).dependencies
  const hooks = pinned['@deepseek-ai/dsh-hooks-claude-code']
  assert.equal(installedVersion('@deepseek-ai/dsh-hooks-claude-code'), hooks)
  assert.equal(installedVersion('@deepseek-ai/dsh-hooks-claude-code/package.json'), hooks)
  assert.equal(installedVersion('@deepseek-ai/definitely-not-installed'), undefined)
})

test('plugin-inventory：toInventoryRows/countByPhase 保留 Loader 顺序与阶段计数', () => {
  const pinned = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }).dependencies
  const snapshot: PluginInventorySnapshot = {
    entries: [
      { entryId: pluginEntryId('include:first'), moduleName: '@deepseek-ai/dsh-hooks-claude-code', enabled: true, fiberPhase: 'active' },
      { entryId: pluginEntryId('include:second'), moduleName: '@deepseek-ai/dsh-pwsh-local', enabled: false, fiberPhase: null },
      { entryId: pluginEntryId('include:third'), moduleName: '@deepseek-ai/dsh-tool-cordis', enabled: true, fiberPhase: 'active' },
    ],
  }
  const rows = toInventoryRows(snapshot)
  assert.deepEqual(rows.map(row => row.moduleName), snapshot.entries.map(entry => entry.moduleName), '顺序就是 Loader 顺序')
  assert.equal(formatInventoryRow(rows[0]!), `@deepseek-ai/dsh-hooks-claude-code@${pinned['@deepseek-ai/dsh-hooks-claude-code']} active`)
  assert.equal(formatInventoryRow(rows[1]!), `@deepseek-ai/dsh-pwsh-local@${pinned['@deepseek-ai/dsh-pwsh-local']} null (disabled)`)
  assert.deepEqual([...countByPhase(rows)], [['active', 2], ['null', 1]])
})
