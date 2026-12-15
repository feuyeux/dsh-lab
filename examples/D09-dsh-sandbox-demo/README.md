# D09 · dsh 的执行边界示例

工具注册了就能执行吗？本示例演示 dsh 的**执行边界栈**：沙箱化文件读写、一次性 shell 命令、沙箱模式、观察策略（写前必须先读）、`/permission` 会话级权限切换，以及持久终端会话与平台实现差异。26 行装配全在 `cordis.patch.yml` 里声明——`bash` / `pwsh` 两套执行器与工具按平台二选一，所以**任何平台实际启用 24 行**——代码里没有一处 `ctx.plugin()`。

全部场景用 `callTool` 直接驱动真实工具管线：**0 个模型 turn、不需要 API key、不访问网络**；各节「实测」为 macOS 输出，仓库内 `runtime/out-node.txt` 与 `runtime/out-bun.txt` 是 Windows 主机留档（两份当前内容一致，均含 S1–S7）。

**平台前置**：实测在 macOS；Windows 上要先给工程目录补一次 FullControl（含 `WRITE_OWNER`），否则 §3 S2 的一次性 shell 会报 `Win32 5`——预期输出与修法见 [§9 运行](#9-运行) 与 §3 S2。

![D09 · 执行边界：工具能力 → 沙箱策略 · 观察策略 · 权限预设](diagrams/sandbox-boundaries.svg)

交互版：[sandbox-boundaries.html](diagrams/sandbox-boundaries.html) · IR 源：[sandbox-boundaries.architecture.json](diagrams/sandbox-boundaries.architecture.json)

> **先跑起来**
>
> ```bash
> cd examples/D09-dsh-sandbox-demo
> pnpm install
> pnpm start          # 打印 S1–S7 七段实测（首行 runtime = node v26.13.1），末行 SANDBOX_OK
> ```
>
> **学完你能** —— 分清 dsh 的「能力」与「权限」两层，自己配出一条会被沙箱与观察策略当场拒绝的调用，并读懂拒绝文案里的升级指引。
> **前置** —— 先读 [D01 · dsh 的 boot 示例](../D01-dsh-boot-demo/README.md)（装配与清单）与 [D05 · dsh 的 agent 循环示例](../D05-dsh-agent-loop-demo/README.md)（工具与 turn 的关系）；本篇全部场景离线，**不需要 key**。

> **引用口径**：本文的 `文件:行号` 指本仓只读快照——dsh 侧 `sources/deepseek-harness`（dsh-v0.3.0-rc.2），cordis 侧 `sources/cordis`（v4.0.0-rc.15）；本示例自身代码按 `src/**` 引用。文中 `sandbox/src/index.ts`、`sandbox-local/src/index.ts`、`sandbox-policy/src/index.ts`、`terminal*/src/index.ts`、`sandbox-windows-acl/src/acl.ts` 是**包内相对路径**，在快照里按包名找（`packages/sandbox/**`、`packages/terminal/**`）。升级依赖后行号会漂，一律按符号名找。

## 0 知识点清单

本篇 十四 个知识点，每个在源码里有稳定锚点 `// [Kn]`——**按锚点搜索比按行号更耐改**（行号会随注释增减漂移，锚点不会）。

| 编号 | 知识点（一句话） | 在哪看 |
|---|---|---|
| K1 | 能力与权限是两层：工具代码一行没改，放行与否由策略缝按会话模式决定 | 第 2 节 · `src/index.ts:84` |
| K2 | 沙箱模式按会话 resolve：`request.mode` → 会话 `sandbox/mode` 事件 → 部署默认，缺省 fail-safe 取 `read-only` | 第 4 节 · `src/index.ts:165` |
| K3 | workspaceRoot 取会话头 cwd，无会话时退回配置根 | 第 8 节 · `src/platform.ts:224` |
| K4 | 观察策略按会话记忆「读过」：未读先编辑被拒，读一次之后放行 | 第 5 节 · `src/index.ts:184` |
| K5 | `/permission` 一条命令联动沙箱模式与审批策略（三档预设） | 第 6 节 · `src/index.ts:204` |
| K6 | 状态属于会话不属于服务：同一 PTY 跨命令保留 cwd 与变量，一次性 exec 与新会话都看不到 | 第 7 节 · `src/scenarios.ts:147` · `src/terminal.ts:68` |
| K7 | 平台链先按平台选：单候选免探测，多候选才做功能探测 | 第 8 节 · `src/platform.ts:45` |
| K8 | 探测是功能性的：每个 runner 真跑一遍 `confine()`，不是查文件是否存在 | 第 8 节 · `src/platform.ts:177` |
| K9 | 候选全不可用即 fail closed（`SANDBOX_UNAVAILABLE`），绝不回落裸执行 | 第 8 节 · `src/platform.ts:257` |
| K10 | 产品没有「我选了谁」的公开字段，靠 `confine()` 返回的 argv 反推实现 | 第 8 节 · `src/platform.ts:111` |
| K11 | 能力探测先行：原生模块能加载 ≠ 会话能活，失败要明确打印原因并跳过断言 | 第 7 节 · `src/terminal.ts:204` · `src/index.ts:228` |
| K12 | 平台二选一：执行器与工具按 `disabled: !!js` 开关，同一份 patch 跨平台可装配 | 第 3 节 · `src/index.ts:113` |
| K13 | 装配全在 patch 清单：`boot()` 读两份 YAML 建树，代码里没有一处 `ctx.plugin()` | 第 9 节 · `src/index.ts:55` |
| K14 | `confine()` 是每条命令执行都过的缝：它不 spawn、不打日志，只算包壳后的 argv；包住它即可观察「命令被包成什么、用哪个模式」 | 第 3 节 · `src/confine-probe.ts:60` |

## 1 机制：能力与权限是两层

dsh 把「能力」和「权限」分成两层：工具管线决定**能不能调**，边界栈决定**调了之后允许做什么**。

| 层 | 服务/包 | 回答的问题 |
|:---|:--------|:-----------|
| 文件边界 | `fs-sandbox` | 这次读写落在允许的路径里吗？ |
| 进程边界 | `sandbox-local` + `pwsh/bash-sandbox` | shell 命令以什么令牌跑？ |
| 策略 | `sandbox-policy` | 当前会话是 read-only / workspace-write / danger-full-access 哪一档？ |
| 观察策略 | `fs-observation-policy` | 编辑之前**读过**这个文件吗？ |
| 预设 | `permission-presets` | `/permission` 一条命令联动沙箱模式与审批策略 |

**判决不发生在工具里，而发生在策略缝上**——同一个 `write` 工具，换个会话模式就从放行变成拒绝，工具代码一行没改。下面七个场景就是这条链的七处观测点。

## 2 场景 S1：沙箱内写文件并读回

**考点** —— K1

**装配**——文件边界：`fs-sandbox` 提供沙箱化 fs，`tool-fs` 把 `read`/`write`/`edit` 注册成工具（块中间的 `fs-observation-policy` 属于 S4，见 §5）：

```yaml
    - id: fs-sandbox
      name: '@deepseek-ai/dsh-fs-sandbox'

    # 观察策略：写之前必须先读、编辑必须基于已读内容（无 inject，挂 fs/* 监听）。
    - id: fs-observation-policy
      name: '@deepseek-ai/dsh-fs-observation-policy'

    - id: tool-fs
      name: '@deepseek-ai/dsh-tool-fs'
```

出处：`examples/D09-dsh-sandbox-demo/cordis.patch.yml:107-115`

**驱动**：

```ts
// ── S1：沙箱内写文件并读回 ─────────────────────────────────────────────────
console.log('\n=== S1 沙箱内写文件并读回 ===')
{
  // 文件名带时间戳：观察策略要求覆盖已存在文件前先读过它，
  // 固定文件名会让第二次运行变成"未读先写"，从而误报失败。
  const path = resolve(HOME, `sandbox-write-${suffix}.txt`)
  // [K1] 能力与权限分层：write 工具本身一行没改，放行与否由策略缝按会话模式决定。
  // 换成 read-only 会话，同一个调用立刻被拒（见 S5）——判决不在工具里。
  const write = await callTool(ctx, 'write', { file_path: path, content: '沙箱内写入\n' }, agent)
  console.log(`write：isError=${write.isError}，${preview(write.content, 80)}`)
  assert(!write.isError, '在沙箱内写新文件失败')
  const read = await callTool(ctx, 'read', { file_path: path }, agent)
  console.log(`read：isError=${read.isError}，${preview(read.content, 80)}`)
  assert(!read.isError && read.content.includes('沙箱内写入'), '读回自己写的文件失败')

  // 边界自证：工作区内写成功不等于“走了沙箱”——裸跑也能成功。真正的铁证是越界被拒：
  // 同一个 write 工具、同一会话，只把目标换到工作区外，沙箱当场拒绝。
  // workspace-write 允许写 workspaceRoot、/tmp 与 os.tmpdir()；越界目标必须同时避开三者。
  const outside = findOutsideWriteTarget(process.cwd(), `.d09-outside-${suffix}.txt`)
  let blocked: string
  try {
    blocked = await expectBoundaryBlocked(ctx, agent, outside)
  } finally {
    try {
      rmSync(outside, { force: true })
    } catch (error) {
      console.warn(`清理越界目标失败（不影响越界判定）：${outside}：${String(error)}`)
    }
  }
  console.log(`越界写（工作区外）：被沙箱拦截 → ${preview(blocked, 96)}`)
}
```

出处：`examples/D09-dsh-sandbox-demo/src/index.ts:78-108`（锚点 [K1] 在 :84）

**实测**：

```text
=== S1 沙箱内写文件并读回 ===
write：isError=false，<path>/Users/han/codingx/dsh-lab/examples/D09-dsh-sandbox-demo/.dsh-home/sandbo…
read：isError=false，<path>/Users/han/codingx/dsh-lab/examples/D09-dsh-sandbox-demo/.dsh-home/sandbo…
越界写（工作区外）：被沙箱拦截 → Error: [sandbox: file access denied under workspace-write mode] [sandbox: escalation available …
```

**机制**——`write`/`read` 走 tool-fs → fs-sandbox，每次读写都交给 `sandboxPolicy.resolve({ session })` 判决：会话头 `cwd` 是 workspace-write 的边界，`.dsh-home` 在边界内所以放行；文件名带时间戳后缀的原因见代码注释。越界目标由 `src/outside-path.ts` 的 `findOutsideWriteTarget()` 挑：它从工作区父目录逐级向上，避开 `workspaceRoot`、`/tmp` 与 `os.tmpdir()`，并要求当前用户可写；工作区在临时目录或文件系统根下找不到安全候选时会明确报错，而不是做假的越界测试。

## 3 场景 S2：一次性 shell 命令

**考点** —— K12、K14

**装配**——进程边界：`subprocess-local` 用私有 runner 子进程执行命令，`sandbox-local` 施加受限令牌，`sandbox-policy` 定档；执行器与工具按平台二选一（同一份 patch 在 Windows 与 POSIX 都能装配）：

```yaml
    - id: subprocess
      name: '@deepseek-ai/dsh-subprocess-local'

    - id: sandbox
      name: '@deepseek-ai/dsh-sandbox-local'

    - id: sandbox-policy
      name: '@deepseek-ai/dsh-sandbox-policy'
      config:
        mode: workspace-write
        workspaceRoot: !!js "process.cwd()"

    # 一次性 shell 执行器：Windows 走 pwsh，其他平台走 bash（按平台二选一）。
    - id: bash-sandbox
      name: '@deepseek-ai/dsh-bash-sandbox'
      disabled: !!js "process.platform === 'win32'"
      config:
        timeoutMs: 60000

    - id: pwsh-sandbox
      name: '@deepseek-ai/dsh-pwsh-sandbox'
      disabled: !!js "process.platform !== 'win32'"

    - id: shell-env
      name: '@deepseek-ai/dsh-shell-env'

    - id: tool-bash
      name: '@deepseek-ai/dsh-tool-bash'
      disabled: !!js "process.platform === 'win32'"

    - id: tool-pwsh
      name: '@deepseek-ai/dsh-tool-pwsh'
      disabled: !!js "process.platform !== 'win32'"
```

出处：`examples/D09-dsh-sandbox-demo/cordis.patch.yml:54-86`

**驱动**：

```ts
// ── S2：一次性 shell 命令 ──────────────────────────────────────────────────
console.log('\n=== S2 一次性 shell 命令 ===')
{
  const toolName = process.platform === 'win32' ? 'pwsh' : 'bash'
  const command = process.platform === 'win32' ? "'sandbox ok' | Write-Output" : 'echo "sandbox ok"'
  const before = confineProbe.calls.length
  const result = await callTool(ctx, toolName, { command, description: '演示一次性 shell 命令' }, agent)
  console.log(`${toolName}：isError=${result.isError}，${preview(result.content, 80)}`)
  assert(!result.isError && result.content.includes('sandbox ok'), `${toolName} 执行失败`)

  // 最直接的证据：这条 shell 执行**触发了一次真实的 confine() 调用**。
  // 探针包住了 ctx.sandbox.confine()，所以日志里能看到「哪条命令、什么模式、包成什么」。
  const calls = confineProbe.calls.slice(before)
  assert(calls.length >= 1, '刚才的 shell 执行没有经过 confine()（被绕过了？）')
  for (const call of calls) {
    console.log(
      `confine() 被调用：mode=${call.mode}，包壳=${call.sandboxed ? '✅ 是' : '⛔ 否（裸执行）'}，`
      + `enforcement=${call.enforcement}`,
    )
    console.log(`  入参 argv：${JSON.stringify(call.input)}`)
    console.log(`  包壳首段：${call.first}`)
  }

  // 「这条 shell 真的走了沙箱吗」——最硬的证据不是“它能跑”，而是工具结果自带的沙箱事实：
  // pwsh-sandbox 把真实命令的 argv 交给 ctx.sandbox.confine()，result.value.sandbox 回报
  // mode / enforcement / denied。enforcement=partial 正是 windows-acl 受限 runner 的特征，
  // 裸执行不会有这个字段。
  const sandboxFacts = (result.value as { sandbox?: { mode?: string; enforcement?: string; denied?: boolean } } | undefined)?.sandbox
  if (sandboxFacts === undefined) {
    throw new Error(`断言失败：${toolName} 结果里没有沙箱事实（裸执行？）`)
  }
  console.log(`沙箱事实：mode=${sandboxFacts.mode}，enforcement=${sandboxFacts.enforcement}，denied=${sandboxFacts.denied}`)
  assert(sandboxFacts.mode === 'workspace-write', `执行模式应为 workspace-write，实际 ${sandboxFacts.mode}`)
  assert(sandboxFacts.denied === false, '正常命令不应被沙箱拒')

  // 补充：这条会话的 confine() 会把命令包成什么——首段是受限 runner、带该 runner 的 profile 参数。
  const shellSel = await currentSelection(ctx, agent)
  console.log(`包壳形态：${shellSel.sandboxed ? '✅ 命令交给受限 runner' : '⛔ 裸执行'}（${shellSel.runner}）`)
  console.log(`完整 argv：${JSON.stringify(shellSel.argv)}`)
  assert(shellSel.sandboxed, '一次性 shell 没有被沙箱包壳（裸执行）')
}
```

出处：`examples/D09-dsh-sandbox-demo/src/index.ts:110-152`（锚点 [K12] 在 :113）

**实测**：

```text
=== S2 一次性 shell 命令 ===
bash：isError=false，sandbox ok
confine() 被调用：mode=workspace-write，包壳=✅ 是，enforcement=full
  入参 argv：["/bin/bash","-c","echo \"sandbox ok\""]
  包壳首段：/usr/bin/sandbox-exec
沙箱事实：mode=workspace-write，enforcement=full，denied=false
包壳形态：✅ 命令交给受限 runner（seatbelt）
```

**机制**——四跳：`bash` 工具 → bash-sandbox（提供 shell 服务）→ subprocess-local 的私有 runner 子进程 → sandbox-local 施加的受限令牌。依赖链是 `pwsh/bash-sandbox` 注入 `subprocess + sandbox + sandboxPolicy` 后提供 shell 服务，`tool-pwsh/tool-bash` 注入 `tools + shell + systemPrompt + shellEnv + workingDirectory`（inject 声明决定服务何时可用，见 [C01 篇](../C01-cordis-seam-demo/README.md) §2）。

**想亲眼看 `confine()` 被调用**——它本身不 spawn、不打日志，只把命令 argv 算成包壳后的 argv，所以默认看不到。本示例在 boot 后给 `ctx.sandbox.confine()` 包了一层探针（`src/confine-probe.ts`），于是上面「实测」的 `confine() 被调用` 那几行是**每条真实 shell 执行都过沙箱的直接证据**：入参是原始 `pwsh ...`，包壳首段变成 `node .../runner.js`。`[K14]`

Windows 上 sandbox-local 的 runner 链是 `['windows-acl']`（`sandbox-local/src/index.ts:178`）。**一句话直觉**：它不是换个程序跑，而是给工作目录与临时目录发一张「只许写、且只能低完整性运行」的通行证；四个 Windows 安全概念（能力 SID / 写权限 / Low 完整性标签 / 拒绝 Everyone 的 ambient 删除权）的细节收在 [§14 附录](#14-附录平台链与-windows-acl-细节)。

这一步对工作目录的 ACL 有硬要求：**必须给当前用户 FullControl（含 WRITE_OWNER），否则 Win32 5**。Windows 上踩到时的错误形态（macOS 不会触发）：

```text
sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(<工作目录>)
```

根因（一次调用同时写 DACL 与 Low 完整性标签，标签住在 SACL 里，而目录所有者的隐式权利只覆盖 READ_CONTROL 与 WRITE_DAC）见附录。修法（在工程目录里执行一次）：

```powershell
$acl = Get-Acl .
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
  $env:USERNAME, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.SetAccessRule($rule)
Set-Acl . $acl
```

首次 grant 会把可继承 ACE 传播到整棵目录树（含 node_modules），大目录会慢；之后的运行命中幂等跳过（精确 ACE + deny + label 三者齐备就不再 apply）。[dsh-jobs-demo](../D11-dsh-jobs-demo/README.md) 等挂 sandbox-local 的示例同样受这条约束。

## 4 场景 S3：沙箱模式

**考点** —— K2、K3

**装配**——复用 S2 的 `sandbox-policy` 行：部署默认 `mode: workspace-write`，`workspaceRoot` 取 `process.cwd()`。

**驱动**：

```ts
// ── S3：沙箱模式 ───────────────────────────────────────────────────────────
console.log('\n=== S3 沙箱模式 ===')
{
  // 服务上没有现成的 mode 字段：部署默认叫 defaultMode，生效策略要按会话
  // resolve()——会话头 cwd 是 workspace-write 边界，会话 sandbox/mode 事件
  // 覆盖部署默认（sandbox-policy/src/index.ts:208-220）。
  const policy = ctx.get('sandboxPolicy' as never) as unknown as {
    defaultMode: string
    workspaceRoot: string
    resolve(request?: { session?: unknown }): { mode: string; workspaceRoot: string }
  }
  const resolved = policy.resolve({ session: agent.session })
  console.log(`部署默认：defaultMode=${policy.defaultMode}，fallbackRoot=${policy.workspaceRoot}`)
  console.log(`会话解析：mode=${resolved.mode}，workspaceRoot=${resolved.workspaceRoot}`)
  assert(policy.defaultMode === 'workspace-write', '部署默认应当是 workspace-write（patch 行）')
  assert(resolved.mode === 'workspace-write', '会话解析策略应当是 workspace-write')
}
```

出处：`examples/D09-dsh-sandbox-demo/src/index.ts:154-173`（锚点 [K2] 在 :165）

**实测**：

```text
=== S3 沙箱模式 ===
部署默认：defaultMode=workspace-write，fallbackRoot=/Users/han/codingx/dsh-lab/examples/D09-dsh-sandbox-demo
会话解析：mode=workspace-write，workspaceRoot=/Users/han/codingx/dsh-lab/examples/D09-dsh-sandbox-demo
```

**机制**——服务上没有现成的 `mode` 字段，生效策略必须按会话 `resolve()`（`sandbox-policy/src/index.ts:208-220`）。优先级在 `:215` 一行里：`request.mode`（显式批准覆盖）→ `overrideOf(session)`（会话最后一条 `sandbox/mode` 事件，`:268-270`）→ `defaultMode`；`defaultMode` 不配时 fail-safe 取 `read-only`（`:138`）。workspaceRoot 取会话头 cwd、无会话时退回配置根（`:223-231`）。

## 5 场景 S4：观察策略——写前必须先读

**考点** —— K4

**装配**——`fs-observation-policy` 无 inject，纯挂 `fs/*` 监听登记「观察」：

```yaml
    - id: fs-observation-policy
      name: '@deepseek-ai/dsh-fs-observation-policy'
```

出处：`examples/D09-dsh-sandbox-demo/cordis.patch.yml:111-112`

**驱动**：

```ts
// ── S4：观察策略——写前必须先读 ─────────────────────────────────────────────
console.log('\n=== S4 观察策略 ===')
{
  const path = resolve(HOME, `sandbox-obs-${suffix}.txt`)
  // 关键：用 node 直接落盘，不经过工具。若用 write 工具建立文件，那次 write
  // 本身就登记了一次"观察"，后面的 edit 自然合法——那样就演示不出策略了。
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'original\n', 'utf8')

  const blind = await callTool(ctx, 'edit', { file_path: path, old_string: 'original', new_string: 'changed' }, agent)
  console.log(`未读先编辑：isError=${blind.isError}，${preview(blind.content, 80)}`)
  assert(blind.isError, '观察策略应当拒绝未读先编辑')

  await callTool(ctx, 'read', { file_path: path }, agent)
  const informed = await callTool(ctx, 'edit', { file_path: path, old_string: 'original', new_string: 'changed' }, agent)
  console.log(`读过之后编辑：isError=${informed.isError}，${preview(informed.content, 80)}`)
  assert(!informed.isError, '读后编辑应当成功')
}
```

出处：`examples/D09-dsh-sandbox-demo/src/index.ts:175-194`（锚点 [K4] 在 :184）

**实测**：

```text
=== S4 观察策略 ===
未读先编辑：isError=true，Error: cannot modify "/Users/han/codingx/dsh-lab/examples/D09-dsh-sandbox-demo/…
读过之后编辑：isError=false，The file /Users/han/codingx/dsh-lab/examples/D09-dsh-sandbox-demo/.dsh-home/san…
```

**机制**——直接落盘的文件没有观察记录，`edit` 被拒（`cannot modify …`）；`read` 一次之后同样的 `edit` 放行。这是防「模型凭记忆盲改文件」的缝；为什么必须用 `writeFileSync` 建文件，见代码注释。

## 6 场景 S5：`/permission` 会话级切换

**考点** —— K5、K1

**装配**——审批、命令、预设三行；`permission-presets` 把三档预设与沙箱模式、审批策略绑在一起：

```yaml
    - id: user-approval
      name: '@deepseek-ai/dsh-user-approval'
      config:
        policy: ask

    - id: commands
      name: '@deepseek-ai/dsh-commands'

    …（中间是进程边界、终端与文件边界各行，见 S1–S4）

    - id: permission
      name: '@deepseek-ai/dsh-permission-presets'
      config:
        presets:
          read-only:
            sandbox: read-only
            approval: ask
          workspace-write:
            sandbox: workspace-write
            approval: ask
          danger-full-access:
            sandbox: danger-full-access
            approval: never
```

出处：`examples/D09-dsh-sandbox-demo/cordis.patch.yml:42-131`

**驱动**：

```ts
// ── S5：/permission 会话级权限切换 ─────────────────────────────────────────
console.log('\n=== S5 /permission 切换 ===')
{
  const names = ctx.commands.list(agent).map(command => command.name)
  console.log(`/permission 命令可见：${names.includes('permission')}`)
  assert(names.includes('permission'), '/permission 命令未注册（permission-presets 行）')

  const signal = new AbortController().signal
  const toReadOnly = await ctx.commands.execute(agent, '/permission read-only', [], signal)
  console.log(`切到 read-only：kind=${toReadOnly?.result.kind}`)
  assert(toReadOnly?.result.kind === 'success', '/permission read-only 执行失败')

  const deniedPath = resolve(HOME, `sandbox-readonly-${suffix}.txt`)
  const denied = await callTool(ctx, 'write', { file_path: deniedPath, content: '不该写进去\n' }, agent)
  console.log(`read-only 下写：isError=${denied.isError}，${preview(denied.content, 80)}`)
  assert(denied.isError, 'read-only 下写操作应当被拒绝')

  const toWrite = await ctx.commands.execute(agent, '/permission workspace-write', [], signal)
  const restored = await callTool(ctx, 'write', { file_path: deniedPath, content: '恢复后可写\n' }, agent)
  console.log(`切回 workspace-write：kind=${toWrite?.result.kind}，写 isError=${restored.isError}`)
  assert(toWrite?.result.kind === 'success' && !restored.isError, '切回 workspace-write 后应当恢复写入')
}
```

出处：`examples/D09-dsh-sandbox-demo/src/index.ts:196-220`（锚点 [K5] 在 :204）

**实测**：

```text
=== S5 /permission 切换 ===
/permission 命令可见：true
切到 read-only：kind=success
read-only 下写：isError=true，Error: [sandbox: file access denied under read-only mode] [sandbox: escalation …
切回 workspace-write：kind=success，写 isError=false
```

**机制**——`/permission` 一条命令同时改沙箱模式与审批策略（三档见上）。切到 read-only 后 `write` 被拒，拒绝文案自带升级指引（`[sandbox: escalation …]`）；判决随会话走，工具与代码全程未变。

## 7 场景 S6：持久终端会话

**考点** —— K6、K11

**装配**——只多两行，且是**零新增缝**：`terminal-bash` 的 `inject` 是 `['terminals','sandboxPolicy','subprocess','workingDirectory']`（`terminal-bash/src/index.ts:28`），四个服务本示例早已在位：

```yaml
    - id: terminal
      name: '@deepseek-ai/dsh-terminal'

    - id: terminal-bash
      name: '@deepseek-ai/dsh-terminal-bash'
      config:
        shellDialect: !!js "process.platform === 'win32' ? 'pwsh' : 'bash'"
        pollIntervalMs: 10
        exactProbeAfterMs: 40
        idleSilenceMs: 300
        handoffGraceMs: 300
        timeoutMs: 10000
        disposeGraceMs: 1000
```

出处：`examples/D09-dsh-sandbox-demo/cordis.patch.yml:92-104`

**驱动**——一次 `spawn`、多次 send（`ctx.terminals` 的真实 API）；`spawn` 那一步在 `src/terminal.ts` 的 `openShell()` 里，会话 id 与 pid 都由它返回：

```ts
  const spawned = await service.spawn(agent, { type: backend, name })
  return { owner: agent, service, id: spawned.sessionId, backend, pid: spawned.pid, motd: spawned.motd }
```

出处：`examples/D09-dsh-sandbox-demo/src/terminal.ts:70-71`（锚点 [K6] 在 :68）

完整的五步判定在 `src/scenarios.ts`：

```ts
// ── S6：持久终端会话 ───────────────────────────────────────────────────────
console.log('\n=== S6 持久终端会话 ===')
{
  // 能力探测先行：PTY 建立在 node-pty 原生模块上，加载成功不等于会话能活
  // （本机 Bun 1.4.5 下子进程在就绪前收到 SIGHUP）。探测失败就明确打印原因并
  // 跳过跨命令断言，不把"没跑"记成"跑过"。
  const capability = await probeTerminalCapability(ctx, agent)
  if (!capability.available) {
    console.log(`能力探测：PTY 后端不可用 → ${capability.reason}`)
    console.log('跳过 S6 的跨命令断言（原因已明确打印；同一场景在 Node 运行时完整跑完）')
  } else {
    const report = await runPersistentTerminal(ctx, agent)
    console.log(renderPersistentReport(report))
    expectPersistentWorked(report)
  }
}
```

出处：`examples/D09-dsh-sandbox-demo/src/index.ts:222-239`（锚点 [K11] 在 :228）

判定本身在 `src/scenarios.ts` 的 `runPersistentTerminal`（节选，逐字）：

```ts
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
    // …（其余字段组装见 src/scenarios.ts）
```

出处：`examples/D09-dsh-sandbox-demo/src/scenarios.ts:131-164`（锚点 [K6] 在 :147）

**实测**（macOS Node；`<workspace>`/`<tmpdir>` 为占位，实际是本机绝对路径）：

```text
=== S6 持久终端会话 ===
后端：shell（terminal 注册表 + terminal-bash；PTY pid 存在=true，启动输出="dsh> "）
同一会话回读（本次运行共 8 次 send，主会话 6 次）：cwd=/private/var/folders/tr/zqmjm0dn6_nfthzqnztrd1gw0000gn/T，token=kept-across-commands
一次性 exec（新进程）：cwd=/Users/han/codingx/dsh-lab/examples/D09-dsh-sandbox-demo，token=<unset>
新开 PTY（pty-3）：cwd=/Users/han/codingx/dsh-lab/examples/D09-dsh-sandbox-demo，token=<unset>
关闭：pty-2+pty-3 → true；剩余会话=0
```
（macOS 实测示例；Windows 主机留档见 [runtime/out-node.txt](runtime/out-node.txt) 第 31–39 行）

**机制**——三个层次：

| 层 | 服务/包 | 作用 |
|:---|:--------|:-----|
| 会话注册表 | `terminal`（`ctx.terminals`） | owner 作用域的会话 id、授权、关闭；本身不碰 PTY（`terminal/src/index.ts:135` spawn、`:224` startSend） |
| PTY 后端 | `terminal-bash` | 起交互式 bash/pwsh、判就绪、有界输出；命令仍经沙箱包一层（`terminal-bash/src/index.ts:204-217`） |
| 驱动 | `src/terminal.ts` | spawn 一次、send 多次、把回显与提示符剥掉（`shellOutput`） |

结论只有一条：同一 PTY 里 `cd`/`export` 对后续每条命令可见，一次性 exec 与新开 PTY 都看不到——**状态属于会话，不属于服务**；判定步骤全部来自实测，不是推断。

三个细节：

- `pty-N` 从 2 开始不是笔误：S6 先跑能力探测（pty-1），关掉它之后才起演示会话（pty-2）；会话 id 由注册表自增（`terminal/src/index.ts:147`），没有对外的"重置计数器"。
- `<tmpdir>` 在 macOS 上是 `/var/folders/...`，`pwd -P` 把它解析成 `/private/var/...`——断言用 `realpathSync` 归一，符号链接不会造成假阴性。
- 就绪判定不靠 sleep：`PROMPT_COMMAND` 先写 OSC `133;D;<code>`、再打印受控提示符 `dsh> `（`terminal-bash/src/index.ts:84`），启动循环只认 `stdin_read` 证据（同文件 `:131-150`）。

**Bun 上 S6 走的是另一条分支。** PTY 建立在 `node-pty` 原生模块上，"模块能加载"不等于"会话能活"：本机 Bun 1.4.5 下子进程在就绪前收到 SIGHUP（`TerminalError[STARTUP_EXITED]`），Node 下正常。S6 因此先跑 `probeTerminalCapability()`（`src/terminal.ts`）：真起一个 PTY、发一条命令、读回 cwd、再关掉；失败就**打印原因并跳过跨命令断言**，不把"没跑"记成"跑过"：

```text
=== S6 持久终端会话 ===
能力探测：PTY 后端不可用 → TerminalError[STARTUP_EXITED]：PTY shell exited during startup
跳过 S6 的跨命令断言（原因已明确打印；同一场景在 Node 运行时完整跑完）
```

## 8 场景 S7：平台实现差异

**考点** —— K7、K8、K9、K10

**装配**——只有 `sandbox` 一行（`dsh-sandbox-local`），无 config："当前平台拿到哪个实现"由包内平台链与探测决定，不由配置决定：

```yaml
    - id: sandbox
      name: '@deepseek-ai/dsh-sandbox-local'
```

出处：`examples/D09-dsh-sandbox-demo/cordis.patch.yml:57-58`

**驱动**：

```ts
// ── S7：平台实现差异 ───────────────────────────────────────────────────────
console.log('\n=== S7 平台实现差异 ===')
{
  const report = await runPlatformDifferences(ctx, agent)
  console.log(renderPlatformReport(report))
  expectPlatformWorked(report)
}
```

出处：`examples/D09-dsh-sandbox-demo/src/index.ts:241-247`

**实测**（macOS；Windows 主机留档见下）：

```text
=== S7 平台实现差异 ===
本机：darwin/arm64
   …（略）
          → SandboxUnavailableError[SANDBOX_UNAVAILABLE]
          → sandbox mode "read-only" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. Install bubblewrap or run a Landlock-enforcing kernel (Linux), ensure sandbox-exec is usable (macOS), or ensure the ACL restricted-token runner can start (Windows) — otherwise switch the consumer to danger-full-access.
```
（macOS 实测示例；Windows 主机留档见 [runtime/out-node.txt](runtime/out-node.txt) 第 41–61 行）

**机制**——`sandbox-local` **先按平台选链**（`sandbox-local/src/index.ts:178` 的 `PLATFORM_CHAINS`），链上多于一个候选才做功能探测（`:553-560` 走链，`:567-595` 四个真实探测），全部不可用就 fail closed（`:546-548`）。三个平台的链、谁在包命令、执法完整度常量（`:196`）与 bwrap / Landlock / Seatbelt / SBPL 的细节收在 [§14 附录](#14-附录平台链与-windows-acl-细节)。

产品没有"我选了谁"的公开字段，所以本示例用 **argv 反推**：`runnerFromArgv()` 从 `confine()` 返回的 argv 认出实现，并同时打印 `enforcement` 与该 runner 的拒绝方言（`denialSignatures`）。

两件事必须说清：

- **探测是功能性的，不是查文件**。每个 runner 都要真跑一遍（`bwrap` 跑一遍 profile、Landlock 跑 `landlock-run --probe`、Seatbelt 跑 `sandbox-exec -p`、windows-acl 跑受限令牌 runner）；所以"二进制在"不等于"能用"，"平台对"也不等于"能包住命令"。
- **不可用就是明确报错**。S7 挑一条本机确实不可用的链，用产品自己的 `confine()` 走一遍，断言抛的是 `SandboxUnavailableError[SANDBOX_UNAVAILABLE]`（`sandbox/src/index.ts:148`）、文案含 `refusing to run the command unconfined`——**没有**"静默回落到裸执行"这条路。

`SandboxInternals`（`sandbox-local/src/index.ts:134`）是源码文档化的测试缝：同一个 runner 在 `chain` 里出现两次，就强制它走真实探测（单候选本来免探测信任）。所以 macOS 上也能把 Linux/Windows 的判定摆到台面上，判定结果仍来自**本机真实探测**，不是硬编码的假值。windows-acl 依赖 Win32 受限令牌 API，非 Windows 主机上**不跑它的 runner**，表里记 `⏭ 跳过探测` + 原因；该分支只在 Windows 上执行。

## 9 运行

```bash
cd examples/D09-dsh-sandbox-demo
pnpm install                 # 33 个运行时依赖 + 3 个 devDependencies
# Windows：先给工程目录补一次 FullControl（含 WRITE_OWNER），否则 S2 报 Win32 5（见 S2 与 §14 附录）
pnpm start                   # Node 侧，末行 SANDBOX_OK
pnpm run start:bun           # Bun 侧（run-bun.mjs 用 Node 拉起 Bun 并注入 preload）
pnpm run typecheck           # 类型检查（0 错误）
pnpm test && pnpm run test:bun   # node:test 八用例（单元 5 + 验收 2 + 表格 1）
```

Windows 上补完 FullControl 之后的预期输出，与 macOS 只差两处：S2 的工具名换成 `pwsh`，S7 的本机平台换成 `win32`（`windows-acl` 进入真实探测而不是 `⏭ 跳过`）：

```text
=== S2 一次性 shell 命令 ===
pwsh：isError=false，sandbox ok
```

（其余场景逐行同形；没补 FullControl 时 S2 直接落 `sandbox-local: windows-acl workspace grant failed: … (Win32 5)`。）

装配总览：`cordis.yml` 是空数组 `[]`，26 行树全在 [cordis.patch.yml](cordis.patch.yml)（九行 base + 十七行边界栈），边界栈按职责分五组：

| 组 | 行 | 职责 |
|:---|:---|:-----|
| 审批与命令（2） | user-approval / commands | `/permission` 预设切换需要 approval 服务与命令注册表 |
| 进程边界（8） | subprocess / sandbox / sandbox-policy / bash-sandbox / pwsh-sandbox / shell-env / tool-bash / tool-pwsh | 受限令牌子进程跑一次性命令，执行器与工具按平台二选一 |
| 持久终端（2） | terminal / terminal-bash | 交互式 shell 的会话注册表与 PTY 后端：同一进程跨多次命令保留 cwd 与环境变量 |
| 文件边界（4） | fs-sandbox / fs-observation-policy / tool-fs / working-directory | 沙箱化 fs + 写前必读的观察登记（`fs-sandbox` 已提供 fs，**不需要另挂 fs-local**） |
| 预设（1） | permission | 三档预设联动沙箱模式与审批策略，注册 `/permission` 命令 |

**考点** —— K13

`src/index.ts` 的 boot 入口——官方 `boot()` 读两份 YAML，场景代码只驱动工具管线与命令：

```ts
const ctx = await boot(
  'dsh-sandbox-demo', CONFIG,
  loadOverlayPatches('dsh-sandbox-demo', PATCH),
  undefined, BASE_URL,
)
```

出处：`examples/D09-dsh-sandbox-demo/src/index.ts:57-61`（锚点 [K13] 在 :55）

`pnpm start` 的实测输出 = 下面两行 + 第 2～8 节的七段实测 + 末行 `SANDBOX_OK`： （Windows 主机留档：[runtime/out-node.txt](runtime/out-node.txt) ／ [runtime/out-bun.txt](runtime/out-bun.txt)；两份当前内容一致，均含 S1–S7）

```text
$ node --import tsx/esm src/index.ts
runtime = node v26.13.1
```

路径尾部的 `…` 是 `preview()` 的 80 字符截断，不是输出缺失；`<path>` 是工具返回里的路径标记。Bun 侧的 preload 必须走 `BUN_OPTIONS` 而不是命令行 `--preload`：subprocess-local 的 runner 是**孙进程**，命令行的 `--preload` 到不了那一层，只有环境变量会一路继承（`runtime/run-bun.mjs`）。Bun 侧与 Node 侧**只差两处**：首行 `runtime = bun 1.4.5`，以及 S6 的能力探测分支（见 S6）；两侧都以 `SANDBOX_OK` 收尾。

几个值得记住的数字：**26 行 patch、33 个运行时依赖、0 处 `ctx.plugin()`、0 个模型 turn**——装配全部来自清单，场景全部用 `callTool` 驱动、不需要 key。tsconfig 与 [dsh-agent-loop-demo](../D05-dsh-agent-loop-demo/tsconfig.json) 逐字节一致；其余场景级结论在 §13 小结逐条收拢。

留档：[runtime/out-node.txt](runtime/out-node.txt) · [runtime/out-bun.txt](runtime/out-bun.txt)（Windows 主机输出，两份当前内容一致，含包管理器提示行；Bun 侧在 PTY 不可用时按 §7 的能力探测分支打印跳过原因，但当前留档不是一次 Bun 采集）。

## 10 文件与验证

```text
D09-dsh-sandbox-demo/
├── cordis.yml              # []，装配全在 patch
├── cordis.patch.yml        # 26 行树（九行 base + 十七行边界栈）
├── package.json / pnpm-workspace.yaml / tsconfig.json   # 依赖（含 node-pty 的 allowBuilds）、双运行时脚本、只做类型检查
├── src/
│   ├── index.ts            # 七场景：S1–S5 驱动 + S6/S7 调用与打印
│   ├── terminal.ts         # 持久终端驱动 + 能力探测（ctx.terminals 的真实 API）
│   ├── platform.ts         # 平台链镜像、argv 反推实现、真实探测表、fail-closed 证据
│   ├── scenarios.ts        # S6/S7 的跑法与断言（index 与测试共用）
│   ├── scenarios.test.ts   # node:test 八用例（单元 5 + 验收 2 + 表格 1）
│   ├── outside-path.ts     # 越界目标选择（避开 workspaceRoot、/tmp 与 os.tmpdir()）
│   └── tools.ts            # callTool/preview 封装（与 tool-pipeline-demo 逐字一致）
├── runtime/
│   ├── run-bun.mjs         # Node 拉 Bun + BUN_OPTIONS 注入 + 版本回退候选
│   ├── bun-preload.mjs     # 只修 runner 分隔符缝（本示例不挂 ptc，无需 shim）
│   ├── out-node.txt        # Windows 主机留档（Node 运行）
│   └── out-bun.txt         # Windows 主机留档（当前与 out-node 内容一致）
└── diagrams/               # 边界链图：SVG / 交互 HTML / IR
```

前置条件：Node ≥ 22.18（实测 v26.13.1，原生类型剥离）；Bun 侧需 ≥ 1.4.4（实测 1.4.5；1.3.x 缺 `node:util.getSystemErrorMessage`，subprocess-local 直接导入失败）。Windows 上先补一次 FullControl（见 S2）。持久终端依赖 `node-pty` 原生模块：`pnpm-workspace.yaml` 的 `allowBuilds` 已放行，否则 S6 会在能力探测里报 `SUBPROCESS_PTY_UNAVAILABLE`。`DSH_HOME` 由代码自己指向工程内的 `.dsh-home`，不需要 API key，不访问网络（`pnpm install` 除外）。

验证：`pnpm start` 打印 S1–S7 七段、末行 `SANDBOX_OK`，与第 2～8 节实测一致；`pnpm run start:bun` 除 `runtime` 行与 S6 分支外一致；再跑一遍 `pnpm start`，时间戳文件名保证观察策略断言仍全过；`pnpm test` 八用例全过（Bun 侧 PTY 不可用时验收用例打印原因并跳过）；跑完 `git status` 里 `cordis.patch.yml` 无变化——运行时改动不写回清单。

## 11 延伸阅读

执行侧服务的公共注册表在 [tools 包](../../sources/deepseek-harness/packages/core/tools/src/index.ts)；「能力服务」这一层的通用形状见 [官方 capability-seams 文档](https://deepseek-harness.github.io/deepseek-harness/reference/capability-seams)。本示例的断言与打印都在本目录 `src/` 下（目录树见 [§10 文件与验证](#10-文件与验证)）。兄弟示例：[dsh-tool-pipeline-demo](../D02-dsh-tool-pipeline-demo/README.md)（工具管线本体，`tools.ts` 与本文逐字一致）、[dsh-hitl-demo](../D08-dsh-hitl-demo/README.md)（审批判决链，与 permission-presets 的 approval 联动同源）、[dsh-jobs-demo](../D11-dsh-jobs-demo/README.md)（run_code 与 workflow 脚下的另一套边界栈）。

## 12 本篇不覆盖

- **模型侧的终端工具协议**：`tool-terminal`（实验包）与 `tool-bash-persistent` 如何把 PTY 暴露成 `terminal_open` / `terminal_send` 之类的工具调用，本示例不演示——它直接走 `ctx.terminals` 服务 API，工具层归 [dsh-tool-pipeline-demo](../D02-dsh-tool-pipeline-demo/README.md) 与 [dsh-chat-demo](../D15-dsh-chat-demo/README.md)。
- **Windows 上的真机实测**：正文的 macOS 实测只打印「跳过 + 原因」；Windows 主机留档（[runtime/out-node.txt](runtime/out-node.txt) 第 41–61 行）记录了 `win32/x64` 上 `windows-acl` 可用与 `partial` 执法完整度；ACL 授权细节与当前机器仍需按 S2 的 FullControl 前置确认。
- **Linux 上 bwrap/Landlock 的真实选中**：本机没有这两个 runner，表里给的是"探测不可用 → fail closed"。Linux 上的仲裁顺序（bwrap 优先、Landlock 兜底、`partial` 报告）由 `PLATFORM_CHAINS` 与探测决定，归源码与 CI。
- **PTY 的后台化与生命周期**：`ctx.jobs` 注册、polling、`kill()` 语义，以及并发 send 被 `SEND_ACTIVE` 拒绝、`terminals.signal()` 转发信号、scrollback 上限与 `truncated` 标记，本示例不演示；jobs 面见 [dsh-jobs-demo](../D11-dsh-jobs-demo/README.md)。
- **Bun 上的 PTY**：本机 Bun 1.4.5 的 `node-pty` 子进程在就绪前收 SIGHUP，S6 由能力探测跳过；这是运行时限制，不是示例分支，换运行时/机器请重跑 `pnpm test` 看探测结论。
- **Seatbelt 被系统移除后的行为**：darwin 单候选免探测，`sandbox-exec` 消失时会在执行期失败而不是探测期；要提前验证，把探测缝的 `chain` 换成 `['seatbelt','seatbelt']`（S7 的探测表就是这么做的）。
- **`session-telemetry`、LSP、web 宿主等无关面**：不在本示例范围。

## 13 小结

这个示例验证了 5 件事：

1. **能力与权限分层**——工具注册 ≠ 放行，判决在策略缝上；同一个 `write` 工具随会话模式从放行变拒绝，代码一行没改。
2. **策略随会话走**——`resolve` 按会话 cwd 与 `sandbox/mode` 事件解析，`/permission` 一条命令联动沙箱模式与审批策略；观察策略按会话登记「读过」。
3. **进程可以比命令活得久**——同一 PTY 里 `cd`/`export` 对后续每条命令可见，一次性 exec 与新会话都看不到；"状态在会话里"是持久终端的全部价值。
4. **实现是探测出来的，不是猜出来的**——平台链 + 功能探测决定 runner；探测失败就 `SANDBOX_UNAVAILABLE`，没有静默回落。
5. **边界有平台成本**——Windows 的 ACL/完整性标签要求真实权限（FullControl 含 WRITE_OWNER），Bun 的 runner 协议缝需要加载期补丁、PTY 子进程在就绪前收 SIGHUP（S6 能力探测跳过）；这些都已处理成"明确打印 + 可判定"，而不是让失败变成沉默。

## 14 附录：平台链与 Windows ACL 细节

正文只留直觉，这里放细节。

### 14.1 三个平台的实现链

| 平台 | 链（按偏好） | 谁在包命令 | 执法完整度 |
|:---|:---|:---|:---|
| linux | `bwrap` → `landlock` | `bwrap <profile> -- …` / `node-addon-system-*/bin/landlock-run …` | 探测报告 `full` 或 `partial` |
| darwin | `seatbelt` | `/usr/bin/sandbox-exec -p <SBPL> -- …` | `full`（单候选免探测；SBPL profile 由构造保证） |
| win32 | `windows-acl` | `node …/dsh-sandbox-windows-acl/lib/runner.js …` | **`partial`**（硬链接可绕路径、读不受限、被包 SID ACL 过的树读不到） |

### 14.2 Windows ACL 的四个概念

sandbox-local 的 Windows runner 链是 `['windows-acl']`（`sandbox-local/src/index.ts:178`），它做的事是**给工作目录与临时目录发一张通行证**，再以低完整性受限令牌跑命令。四件事：

1. **能力 SID（capability SID）**：把写入权限制在「这个进程专用的 SID」上，而不是给用户或 Everyone 授予写权限——令牌带上它才写得进去，别人复制不走。
2. **写权限（DACL）**：目录与临时目录需要一条允许写、拒绝 Everyone ambient 删除权的 ACE；这条 ACE 也让「首次 grant 传播整棵树」变慢。
3. **Low 完整性标签（SACL）**：目录被打上低完整性标签，低完整性进程写它、完整性高的进程读它——这是 Windows 侧的「低权限运行」。
4. **拒绝 Everyone 的 ambient 删除权**：目录默认带 Everyone 的 delete 权限，不收掉的话低完整性令牌仍能删——所以要显式 deny。

根因在源码注释里写死：「The directory must be owned by the caller AND grant WRITE_OWNER」（`sandbox-windows-acl/src/acl.ts:368`）——`grantWrite` 一次调用同时写 DACL 和 Low 完整性标签，标签住在 SACL 里，而目录所有者的隐式权利只覆盖 READ_CONTROL 与 WRITE_DAC；所以工程目录必须给当前用户 FullControl（含 WRITE_OWNER），否则报 `Win32 5`。修法见 §3 S2。

上一篇：[D08 · dsh 的人机协作示例（HITL）](../D08-dsh-hitl-demo/README.md) ｜ 下一篇：[D10 · dsh 的委派示例](../D10-dsh-subagent-demo/README.md)
