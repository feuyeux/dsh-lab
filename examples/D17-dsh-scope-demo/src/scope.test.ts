/**
 * scope.test.ts —— D17 的四条硬验收。
 *
 * 每条断言都对着 `@deepseek-ai/dsh-scope` 的一个可观察承诺：
 *   验收 1：注册视图（ScopedLayers / NamedEntries / AnonymousEntries）——nearest wins、
 *           父不被子遮蔽、dispose 只回收自己那一层；
 *   验收 2：事件路由（scopeTarget）——沿 scope 链向上放行，不向下、不平级；
 *   验收 3：未打 tag 的监听器全局可见，并钉住载体证据函数；
 *   验收 4：与 ctx.isolate() 对照——realm 分服务可见性，scope 不改变服务注册。
 *
 * 测试名以「验收Nx」开头，README 的验收表按这个名字回指。
 *
 * @module dsh-lab/d17/scope.test
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  carrierKeyOf, createScope, isScopeCarrier, scopeChainOf, scopeOf, scopeParentOf,
} from '@deepseek-ai/dsh-scope'
import { PING, listen, pingTarget } from './events.ts'
import type { PingHit } from './events.ts'
import { LAB_CONFIG, LabConfig, createRealmPair } from './isolate.ts'
import { createScopeLab } from './lab.ts'
import type { ScopeLab } from './lab.ts'

const base = { label: 'lab' }

/** 每个用例一个独立实验台，结束时逆序回收。 */
async function withLab(run: (lab: ScopeLab) => Promise<void> | void): Promise<void> {
  const lab = createScopeLab()
  try {
    await run(lab)
  } finally {
    await lab.dispose()
  }
}

// ── 验收 1：注册视图 ────────────────────────────────────────────────────────

test('验收1a · 父子 scope 各注册同名条目：子读子的那份，父仍读父的那份', async () => {
  await withLab((lab) => {
    const { prompts } = lab
    // 每个 scope 自己的那份，一字不差。
    assert.equal(prompts.exact(lab.childKey)?.named.get('greet')?.body, 'child greet')
    assert.equal(prompts.exact(lab.parentKey)?.named.get('greet')?.body, 'parent greet')
    // 各自视图读到最近的一层。
    assert.equal(prompts.resolve(lab.childKey, 'greet'), 'child greet')
    assert.equal(prompts.resolve(lab.parentKey, 'greet'), 'parent greet')
    // 互不遮蔽：子的注册没有改写父层的值，父层也没有混进子的条目。
    assert.deepEqual([...prompts.exact(lab.parentKey)!.named.values()].map((f) => f.body), ['parent greet'])
    assert.deepEqual([...prompts.exact(lab.childKey)!.named.values()].map((f) => f.body), ['child greet'])
  })
})

test('验收1b · 全局层与祖先层沿链合成：nearest wins，父看不到子的层', async () => {
  await withLab((lab) => {
    const { prompts } = lab
    assert.equal(prompts.resolve(undefined, 'greet'), 'global greet')
    // 子 scope 的链：global → parent → child，最近的一层说了算。
    assert.equal(prompts.resolve(lab.childKey, 'greet'), 'child greet')
    // 父 scope 的链：global → parent；子的层不在链上。
    assert.equal(prompts.resolve(lab.parentKey, 'greet'), 'parent greet')
    // 兄弟没有自己的层，继承父层；读不会建层。
    assert.equal(prompts.resolve(lab.siblingKey, 'greet'), 'parent greet')
    assert.equal(prompts.exact(lab.siblingKey), undefined)
    // chainLayers 的顺序：最远祖先在前、最近的在后。
    assert.deepEqual(prompts.layers.chainLayers(lab.childKey).map((table) => table.scope), [lab.parentKey, lab.childKey])
    assert.equal(prompts.layers.chainLayers(undefined).length, 0)
    // 合成结果按名字去重：三层同名只留生效的一条。
    assert.deepEqual(prompts.visible(lab.childKey).map((f) => f.name), ['greet'])
  })
})

test('验收1c · 同名重复只在本层报错：跨 scope 同名是正常用法', async () => {
  await withLab((lab) => {
    const { prompts } = lab
    // 同一个 scope 层里再插一次同名 → 由调用方提供的 duplicateError 报错。
    assert.throws(
      () => prompts.named(lab.child.ctx, 'greet', 'child greet again'),
      /已在.*层注册（scope 层）/,
    )
    // 失败不影响原有条目。
    assert.equal(prompts.resolve(lab.childKey, 'greet'), 'child greet')
    // 换一个 scope 注册同名 → 合法，且只影响那个 scope 的视图。
    prompts.named(lab.sibling.ctx, 'greet', 'sibling greet')
    assert.equal(prompts.resolve(lab.siblingKey, 'greet'), 'sibling greet')
    assert.equal(prompts.resolve(lab.childKey, 'greet'), 'child greet')
    assert.equal(prompts.resolve(lab.parentKey, 'greet'), 'parent greet')
  })
})

test('验收1d · dispose 子 scope 只回收子层：父层与父视图不变，变更通知 +2', async () => {
  await withLab(async (lab) => {
    const { prompts } = lab
    assert.equal(prompts.revision, 5) // global/parent/child 三份 greet + 两条匿名 note
    await lab.child.dispose()
    // 子层连同两条贡献被回收。
    assert.equal(prompts.exact(lab.childKey), undefined)
    assert.deepEqual(prompts.notes(lab.childKey).map((f) => f.body), ['parent note'])
    // 子视图回落到父层；父视图一个字节都没变。
    assert.equal(prompts.resolve(lab.childKey, 'greet'), 'parent greet')
    assert.equal(prompts.resolve(lab.parentKey, 'greet'), 'parent greet')
    assert.equal(prompts.exact(lab.parentKey)?.named.get('greet')?.body, 'parent greet')
    assert.deepEqual(prompts.notes(lab.parentKey).map((f) => f.body), ['parent note'])
    // 两条贡献的回收各触发一次变更通知。
    assert.equal(prompts.revision, 7)
    // dispose 幂等：场景前面已经回收过一次，这里再来一次不报错。
    await lab.child.dispose()
    assert.equal(prompts.revision, 7)
  })
})

test('验收1e · AnonymousEntries 沿链向下继承，同值也是两份独立注册', async () => {
  await withLab((lab) => {
    const { prompts } = lab
    // 子看到父的匿名条目 + 自己的；父只看到自己的。
    assert.deepEqual(prompts.notes(lab.childKey).map((f) => f.body), ['parent note', 'child note'])
    assert.deepEqual(prompts.notes(lab.parentKey).map((f) => f.body), ['parent note'])
    assert.deepEqual(prompts.notes(undefined), [])
    // 同一层里 append 两次相同的值：仍是两条，undo 只撤自己那一条。
    const undo = prompts.anonymous(lab.child.ctx, 'same', 'same body')
    prompts.anonymous(lab.child.ctx, 'same', 'same body')
    assert.deepEqual(
      prompts.notes(lab.childKey).filter((f) => f.body === 'same body').length,
      2,
    )
    undo()
    assert.deepEqual(
      prompts.notes(lab.childKey).filter((f) => f.body === 'same body').length,
      1,
    )
  })
})

// ── 验收 2：事件路由 ────────────────────────────────────────────────────────

test('验收2a · 祖先 scope 的监听器收到子 scope 派发的事件（向上放行）', async () => {
  await withLab(async (lab) => {
    const hits: PingHit[] = []
    const offRoot = listen(lab.root, 'untagged', hits)
    const offParent = listen(lab.parent.ctx, 'parent', hits)
    const offChild = listen(lab.child.ctx, 'child', hits)
    try {
      lab.root.emit(pingTarget(base, lab.childKey), PING, base, 'child')
      assert.deepEqual(hits.map((hit) => hit.listener), ['untagged', 'parent', 'child'])
      // subject 只在参数里，监听器读得到；route 也原样到达。
      assert.ok(hits.every((hit) => hit.subject === 'lab' && hit.route === 'child'))
    } finally {
      await offRoot()
      await offParent()
      await offChild()
    }
  })
})

test('验收2b · 子 scope 的监听器收不到父 / 兄弟 scope 的事件', async () => {
  await withLab(async (lab) => {
    const hits: PingHit[] = []
    const offParent = listen(lab.parent.ctx, 'parent', hits)
    const offChild = listen(lab.child.ctx, 'child', hits)
    const offSibling = listen(lab.sibling.ctx, 'sibling', hits)
    try {
      lab.root.emit(pingTarget(base, lab.parentKey), PING, base, 'parent')
      assert.deepEqual(hits.map((hit) => hit.listener), ['parent'])

      hits.length = 0
      lab.root.emit(pingTarget(base, lab.siblingKey), PING, base, 'sibling')
      assert.deepEqual(hits.map((hit) => hit.listener), ['parent', 'sibling'])

      hits.length = 0
      lab.root.emit(pingTarget(base, lab.childKey), PING, base, 'child')
      assert.deepEqual(hits.map((hit) => hit.listener), ['parent', 'child'])
      assert.ok(!hits.some((hit) => hit.listener === 'sibling'))
    } finally {
      await offParent()
      await offChild()
      await offSibling()
    }
  })
})

test('验收2c · scopeTarget 保留 base 自己的 Context.filter（两者求与）', async () => {
  await withLab(async (lab) => {
    const allowed = new Set<Context>([lab.parent.ctx])
    // 底座只放行白名单里的 context；scope 过滤再叠加在它之上。
    const restricted = {
      label: 'lab',
      [Context.filter]: (ctx: Context) => allowed.has(ctx),
    }
    const hits: PingHit[] = []
    const offRoot = listen(lab.root, 'untagged', hits)
    const offParent = listen(lab.parent.ctx, 'parent', hits)
    const offChild = listen(lab.child.ctx, 'child', hits)
    try {
      lab.root.emit(pingTarget(restricted, lab.childKey), PING, base, 'child')
      // 未打 tag 的监听器也过不了底座 filter；只有同时满足两个条件的那一个命中。
      assert.deepEqual(hits.map((hit) => hit.listener), ['parent'])
    } finally {
      await offRoot()
      await offParent()
      await offChild()
    }
  })
})

// ── 验收 3：未打 tag 的监听器与载体证据 ────────────────────────────────────

test('验收3a · 未打 tag 的监听器对任意 scope 派发都可见', async () => {
  await withLab(async (lab) => {
    const hits: PingHit[] = []
    const off = listen(lab.root, 'untagged', hits)
    try {
      for (const [key, route] of [
        [undefined, 'unkeyed'],
        [lab.parentKey, 'parent'],
        [lab.childKey, 'child'],
        [lab.siblingKey, 'sibling'],
      ] as const) {
        hits.length = 0
        lab.root.emit(pingTarget(base, key), PING, base, route)
        assert.equal(hits.length, 1, `派发给 ${route} 时未打 tag 的监听器必须命中`)
        assert.equal(hits[0].listener, 'untagged')
        assert.equal(hits[0].route, route)
      }
    } finally {
      await off()
    }
  })
})

test('验收3b · 载体证据：isScopeCarrier / carrierKeyOf / scopeChainOf', async () => {
  await withLab((lab) => {
    const target = pingTarget(base, lab.childKey)
    const unkeyed = pingTarget(base, undefined)

    assert.equal(isScopeCarrier(target), true)
    assert.equal(isScopeCarrier(base), false)
    assert.equal(isScopeCarrier(lab.root), false)
    assert.equal(carrierKeyOf(target), lab.childKey)
    assert.equal(carrierKeyOf(unkeyed), undefined)
    assert.equal(carrierKeyOf(base), undefined)
    // 载体只带路由状态，subject 的属性读不到（subject 走事件参数）。
    assert.equal('label' in target, false)

    // 一条父链同时供两个方向使用：注册视图向下继承，事件放行向上追溯。
    assert.deepEqual(scopeChainOf(lab.childKey), [lab.childKey, lab.parentKey])
    assert.deepEqual(scopeChainOf(lab.parentKey), [lab.parentKey])
    assert.deepEqual(scopeChainOf(undefined), [])
    assert.equal(scopeParentOf(lab.childKey), lab.parentKey)
    assert.equal(scopeParentOf(lab.parentKey), undefined)

    // scopeOf 读 context 上最近的 tag。
    assert.equal(scopeOf(lab.root), undefined)
    assert.equal(scopeOf(lab.parent.ctx), lab.parentKey)
    assert.equal(scopeOf(lab.child.ctx), lab.childKey)
  })
})

test('验收3c · 未打 tag 的载体只放行未打 tag 的监听器', async () => {
  await withLab(async (lab) => {
    const hits: PingHit[] = []
    const offRoot = listen(lab.root, 'untagged', hits)
    const offParent = listen(lab.parent.ctx, 'parent', hits)
    const offChild = listen(lab.child.ctx, 'child', hits)
    try {
      lab.root.emit(pingTarget(base, undefined), PING, base, 'unkeyed')
      assert.deepEqual(hits.map((hit) => hit.listener), ['untagged'])
    } finally {
      await offRoot()
      await offParent()
      await offChild()
    }
  })
})

test('验收3d · { global: true } 是显式逃生门：连底座 filter 也不看', async () => {
  await withLab(async (lab) => {
    let escaped = 0
    const off = lab.sibling.ctx.on(PING, () => { escaped += 1 }, { global: true })
    const restricted = { label: 'lab', [Context.filter]: () => false }
    try {
      lab.root.emit(pingTarget(base, lab.childKey), PING, base, 'child')
      assert.equal(escaped, 1)
      // 底座 filter 恒 false 也拦不住 global 监听器。
      lab.root.emit(pingTarget(restricted, lab.childKey), PING, base, 'child')
      assert.equal(escaped, 2)
    } finally {
      await off()
    }
  })
})

// ── 验收 4：scope ≠ isolate ────────────────────────────────────────────────

test('验收4a · 两个 isolate realm 各一份同名服务，root 读不到', async () => {
  const pair = await createRealmPair()
  try {
    assert.equal(pair.configA.tag, 'realm-a')
    assert.equal(pair.configB.tag, 'realm-b')
    assert.notEqual(pair.configA.tag, pair.configB.tag)
    assert.equal(pair.realmA.get(LAB_CONFIG)?.tag, 'realm-a')
    assert.equal(pair.realmB.get(LAB_CONFIG)?.tag, 'realm-b')
    // realm 内的服务不出 realm。
    assert.equal(pair.root.get(LAB_CONFIG), undefined)
  } finally {
    await pair.dispose()
  }
})

test('验收4b · scope 不改变服务注册：读到 realm 那份，再注册同名服务直接冲突', async () => {
  const pair = await createRealmPair()
  const scopedA = createScope(pair.realmA, {})
  try {
    // scope 不改服务可见性：读到的还是铸它的 realm 那一份。
    assert.equal(scopedA.ctx.get(LAB_CONFIG)?.tag, 'realm-a')
    // 再开一个 realm B 下的 scope：各读各的，scope 没有新建服务域。
    const scopedB = createScope(pair.realmB, {})
    try {
      assert.equal(scopedB.ctx.get(LAB_CONFIG)?.tag, 'realm-b')
    } finally {
      await scopedB.dispose()
    }
    // scope 不是隔离边界：在 scope 里注册同名服务，直接撞上 realm 里的实现。
    await assert.rejects(
      async () => { await scopedA.ctx.plugin(LabConfig, 'scoped') },
      /has been registered/,
    )
    // 冲突之后 realm 的服务原样可用。
    assert.equal(pair.realmA.get(LAB_CONFIG)?.tag, 'realm-a')
  } finally {
    await scopedA.dispose()
    await pair.dispose()
  }
})
