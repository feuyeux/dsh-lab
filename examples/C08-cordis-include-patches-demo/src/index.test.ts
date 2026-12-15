/**
 * C08 的断言：每个场景一条 test + 一条真实子进程入口。
 * 全部跑在本示例的临时副本上（tmp/case-*），不弄脏仓库。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  boot, includeOf, nestedIds, pathsOf, readChannel, rowBlock, scene1, scene2, scene3, scene4, stateOf,
  type Paths,
} from './index.ts'
import { Spec } from '@cordisjs/spec'
import type { Include } from '@cordisjs/include'
import type { NotifierEvent } from './plugins/notifier.ts'
import type { Context } from 'cordis'

const EXAMPLE = fileURLToPath(new URL('..', import.meta.url))

async function workspace(): Promise<string> {
  await mkdir(join(EXAMPLE, 'tmp'), { recursive: true })
  const dir = await mkdtemp(join(EXAMPLE, 'tmp', 'case-'))
  await cp(join(EXAMPLE, 'cordis.yml'), join(dir, 'cordis.yml'))
  await cp(join(EXAMPLE, 'profiles'), join(dir, 'profiles'), { recursive: true })
  await cp(join(EXAMPLE, 'src'), join(dir, 'src'), {
    recursive: true,
    filter: (source) => !source.endsWith('.test.ts'),
  })
  await symlink(join(EXAMPLE, 'node_modules'), join(dir, 'node_modules'), 'junction')
  return dir
}

async function withTree(fn: (ctx: Context, paths: Paths, events: NotifierEvent[]) => Promise<void>) {
  const dir = await workspace()
  const tree = await boot(dir)
  try {
    await fn(tree.ctx, pathsOf(dir), tree.events)
  } finally {
    await tree.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
}

function capture() {
  const lines: string[] = []
  const out = (line = '') => { lines.push(line) }
  return { text: () => lines.join('\n'), out }
}

test('① include：每层 Include 只管自己的声明，跨文件要拿对应实例', async () => {
  await withTree(async (ctx, paths) => {
    const seen = capture()
    await scene1(ctx, paths, seen.out)

    assert.match(seen.text(), /root\.resolve\('welcome'\) ✗ 失败/)
    assert.match(seen.text(), /base\.resolve\('welcome'\) ✓ 命中/)
    const root = ctx[Spec.hostKey] as Include
    const base = includeOf(ctx, 'base')
    assert.ok(root.resolve('base'))
    assert.equal(root.resolve('welcome'), undefined)
    assert.equal(base.resolve('welcome')?.config.id, 'welcome')
    assert.equal(stateOf(base.resolve('debug-log')!), '禁用')
  })
})

test('② patches：改字段 / 加行 / name 对不上跳过；父清单始终赢且不改子文件', async () => {
  await withTree(async (ctx, paths) => {
    const seen = capture()
    await scene2(ctx, paths, seen.out)
    const disk = await readFile(paths.base, 'utf8')

    // 改字段：磁盘仍是 console，运行树是 slack
    const base = includeOf(ctx, 'base')
    assert.equal(readChannel(rowBlock(disk, 'welcome')), 'console')
    assert.equal(base.resolve('welcome')?.config.config?.channel, 'slack')
    assert.equal(disk.includes('channel: slack'), false)

    // 加行：磁盘没有 webhook，运行树里有 webhook 行
    assert.deepEqual(nestedIds(rowBlock(disk, 'notify-group')), ['email'])
    assert.ok(base.resolve('webhook'))
    assert.equal(disk.includes('webhook'), false)

    // name 校验：不符则跳过，email 保持启用
    assert.equal(stateOf(base.resolve('email')!), 'ACTIVE')
    assert.match(seen.text(), /磁盘=manual，树里仍=slack/)
  })
})

test('③ 写回与 !!js：update 只写回子文件，!!js 标签保留且只在加载期求值', async () => {
  await withTree(async (ctx, paths, events) => {
    const rootBefore = await readFile(paths.root, 'utf8')
    const baseBefore = await readFile(paths.base, 'utf8')
    await scene3(ctx, paths, events, capture().out)
    const baseAfter = await readFile(paths.base, 'utf8')

    assert.equal(await readFile(paths.root, 'utf8'), rootBefore, 'cordis.yml 不能被改动')
    assert.notEqual(baseAfter, baseBefore, 'profiles/base.yml 必须被重写')
    assert.match(rowBlock(baseAfter, 'digest'), /disabled: true/)
    assert.equal(baseAfter.includes('#'), false, '整份重写后注释丢失')
    assert.match(rowBlock(baseAfter, 'debug-log'), /disabled: !!js true/)
    assert.match(rowBlock(baseAfter, 'email'), /disabled: !!js false/)
    const base = includeOf(ctx, 'base')
    assert.equal(stateOf(base.resolve('digest')!), '禁用')
    assert.equal(stateOf(base.resolve('email')!), 'ACTIVE')
  })
})

test('④ 删子文件：refresh 不抛错；改动留内存；文件回来后冲突 file wins、无冲突补写', async () => {
  await withTree(async (ctx, paths, events) => {
    const seen = capture()
    await scene4(ctx, paths, events, seen.out)
    const disk = await readFile(paths.base, 'utf8')

    assert.match(seen.text(), /不抛错/)
    const base = includeOf(ctx, 'base')
    assert.equal(base.resolve('email')?.config.config?.channel, 'from-file')
    assert.equal(base.resolve('digest')?.config.config?.channel, 'after-delete')
    assert.equal(readChannel(rowBlock(disk, 'email')), 'from-file')
    assert.equal(readChannel(rowBlock(disk, 'digest')), 'after-delete')
    assert.equal(disk.includes('from-memory'), false)
  })
})

test('⑤ 完整入口：真实子进程跑完四个场景，退出码 0，跑完文件还原', async () => {
  const dir = await workspace()
  try {
    const rootBefore = await readFile(join(dir, 'cordis.yml'), 'utf8')
    const baseBefore = await readFile(join(dir, 'profiles', 'base.yml'), 'utf8')
    const child = spawn(process.execPath, ['src/index.ts'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))

    assert.equal(code, 0, `期望退出码 0，实际 ${code}\n${stdout}\n${stderr}`)
    for (const mark of ['=== ①', '=== ②', '=== ③', '=== ④', 'C08_INCLUDE_PATCHES_OK']) {
      assert.ok(stdout.includes(mark), `输出缺少 ${mark}\n${stdout}`)
    }
    assert.equal(stderr, '', `stderr 应为空：\n${stderr}`)
    assert.equal(await readFile(join(dir, 'cordis.yml'), 'utf8'), rootBefore)
    assert.equal(await readFile(join(dir, 'profiles', 'base.yml'), 'utf8'), baseBefore)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
