/**
 * dsh-scope-demo —— scope 的两级隔离，四个场景：
 *   S1 注册视图：父子 scope 各注册一份同名条目，nearest wins，父不被子遮蔽；
 *      dispose 子 scope 只回收子层，父照旧。
 *   S2 事件路由：祖先 scope 的监听器收到子 scope 派发的事件，子/兄弟收不到反向事件。
 *   S3 未打 tag 的监听器是全局通道，并打印载体证据（isScopeCarrier / carrierKeyOf /
 *      scopeChainOf）。
 *   S4 与 ctx.isolate('name') 对照：realm 分的是服务可见性，scope 不改变服务注册。
 *
 * 关键认识：scope 只做两件事——给注册打一个「归属 + 可见范围」的 tag，
 * 给事件派发提供一个「沿父链向上放行」的 thisArg 过滤器；它不是沙箱，也不是服务隔离。
 *
 * 出题意图：四个场景把 scope 的两条规则各演两遍——注册视图（同名三份、nearest wins、
 * dispose 只回收自己那层）与事件路由（只向上放行、未打 tag 的监听器是公共频道），
 * 最后与 ctx.isolate() 并列对照：别把 scope 当 isolate 用。
 * 知识点锚点：[K10] [K11]（编号见 README「0 知识点清单」）
 *
 * 全程 in-process：`new Context()` 起树，不 boot、不读 DSH_HOME、不落 .dsh-home，
 * 不需要 LLM_API_KEY。Node 与 Bun 双运行时，输出除首行 runtime 标识外逐行一致。
 */

import { carrierKeyOf, createScope, isScopeCarrier, scopeChainOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import { PING, listen, pingTarget } from './events.ts'
import type { PingHit } from './events.ts'
import { LAB_CONFIG, LabConfig, createRealmPair } from './isolate.ts'
import { createScopeLab } from './lab.ts'
import type { ScopeLab } from './lab.ts'

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`
console.log(`runtime = ${runtime}`)

function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(`断言失败：${message}`)
}

/** 把 key 链翻成人能读的名字（nearest first）。 */
function chainLabels(lab: ScopeLab, key: ScopeKey | undefined): string {
  const names = new Map<ScopeKey, string>([
    [lab.parentKey, 'parent'],
    [lab.childKey, 'child'],
    [lab.siblingKey, 'sibling'],
  ])
  const labels = scopeChainOf(key).map((entry) => names.get(entry) ?? '?')
  return labels.length === 0 ? '(空)' : labels.join(' → ')
}

/** 命中列表压成一行：监听器名 + 它从参数里读到的 subject。 */
function hitLine(hits: readonly PingHit[]): string {
  if (hits.length === 0) return '(无人命中)'
  return hits.map((hit) => `${hit.listener}${hit.subject === 'lab' ? '' : `(${hit.subject})`}`).join(', ')
}

const base = { label: 'lab' }

// ── S1：注册视图——nearest wins，父子互不遮蔽 ───────────────────────────────
console.log('\n=== S1 注册视图：global / parent / child 各一份 greet ===')
{
  const lab = createScopeLab()
  const { prompts } = lab
  try {
    console.log(`scope 链（child）= ${chainLabels(lab, lab.childKey)}`)
    console.log(`global 视图 greet = ${prompts.resolve(undefined, 'greet')}`)
    console.log(`parent 视图 greet = ${prompts.resolve(lab.parentKey, 'greet')}`)
    console.log(`child  视图 greet = ${prompts.resolve(lab.childKey, 'greet')}`)
    console.log(`parent exact 层 greet = ${prompts.exact(lab.parentKey)?.named.get('greet')?.body}`)
    console.log(`child  exact 层 greet = ${prompts.exact(lab.childKey)?.named.get('greet')?.body}`)
    console.log(`child 的匿名链 = ${prompts.notes(lab.childKey).map((fragment) => fragment.body).join(' → ')}`)
    console.log(`parent 的匿名链 = ${prompts.notes(lab.parentKey).map((fragment) => fragment.body).join(' → ')}`)

    assert(prompts.resolve(undefined, 'greet') === 'global greet', 'global 视图应当读到 global 层')
    assert(prompts.resolve(lab.parentKey, 'greet') === 'parent greet', '父 scope 应当读到父层')
    assert(prompts.resolve(lab.childKey, 'greet') === 'child greet', '子 scope 应当读到子层（nearest wins）')
    assert(prompts.exact(lab.parentKey)?.named.get('greet')?.body === 'parent greet', '父层不能被子的注册改写')
    assert(prompts.exact(lab.childKey)?.named.get('greet')?.body === 'child greet', '子层只有子自己的那份')
    assert(prompts.notes(lab.childKey).length === 2, '子 scope 沿链继承父的匿名条目')
    assert(prompts.notes(lab.parentKey).length === 1, '父 scope 看不到子的匿名条目')

    const revisionBefore = prompts.revision
    await lab.child.dispose()
    const revisionAfter = prompts.revision
    console.log(`dispose child 后：child 视图 greet = ${prompts.resolve(lab.childKey, 'greet')}`)
    console.log(`dispose child 后：parent 视图 greet = ${prompts.resolve(lab.parentKey, 'greet')}`)
    console.log(`dispose child 后：child exact 层 = ${prompts.exact(lab.childKey) === undefined ? '(已回收)' : '(仍在)'}，revision ${revisionBefore} → ${revisionAfter}`)

    assert(prompts.exact(lab.childKey) === undefined, 'dispose 子 scope 应当回收子层')
    assert(prompts.resolve(lab.childKey, 'greet') === 'parent greet', '子层回收后回落到父层')
    assert(prompts.resolve(lab.parentKey, 'greet') === 'parent greet', '父层不受子 dispose 影响')
    assert(prompts.notes(lab.parentKey).length === 1, '父的匿名条目不受子 dispose 影响')
    assert(revisionAfter === revisionBefore + 2, '回收子层的两条贡献应当触发两次变更通知')
  } finally {
    await lab.dispose()
  }
}

// ── S2：事件路由——只沿 scope 链向上放行 ─────────────────────────────────────
console.log('\n=== S2 事件路由：向父放行，向子/平级不放行 ===')
{
  const lab = createScopeLab()
  const hits: PingHit[] = []
  try {
    const offs = [
      listen(lab.root, 'untagged', hits),
      listen(lab.parent.ctx, 'parent', hits),
      listen(lab.child.ctx, 'child', hits),
      listen(lab.sibling.ctx, 'sibling', hits),
    ]

    for (const [key, route] of [
      [lab.childKey, 'child'],
      [lab.parentKey, 'parent'],
      [lab.siblingKey, 'sibling'],
    ] as const) {
      hits.length = 0
      lab.root.emit(pingTarget(base, key), PING, base, route)
      console.log(`派发给 ${route.padEnd(7)} → ${hitLine(hits)}`)
    }

    hits.length = 0
    lab.root.emit(pingTarget(base, lab.childKey), PING, base, 'child')
    const toChild = new Set(hits.map((hit) => hit.listener))
    assert(toChild.has('untagged') && toChild.has('parent') && toChild.has('child'), '祖先与本人必须收到子 scope 的事件')
    assert(!toChild.has('sibling'), '兄弟 scope 不能收到子 scope 的事件')

    hits.length = 0
    lab.root.emit(pingTarget(base, lab.parentKey), PING, base, 'parent')
    const toParent = new Set(hits.map((hit) => hit.listener))
    assert(toParent.has('untagged') && toParent.has('parent'), '父 scope 的事件必须到达父自己的监听器')
    assert(!toParent.has('child') && !toParent.has('sibling'), '事件不向下、不平级')

    hits.length = 0
    lab.root.emit(pingTarget(base, lab.siblingKey), PING, base, 'sibling')
    const toSibling = new Set(hits.map((hit) => hit.listener))
    assert(toSibling.has('untagged') && toSibling.has('parent') && toSibling.has('sibling'), '父与兄弟本人必须收到 sibling 的事件')
    assert(!toSibling.has('child'), '兄弟之间不互通')

    for (const off of offs) await off()
  } finally {
    await lab.dispose()
  }
}

// ── S3：未打 tag 的监听器 + 载体证据 ─────────────────────────────────────────
console.log('\n=== S3 未打 tag 的监听器：全局通道与载体证据 ===')
{
  const lab = createScopeLab()
  const hits: PingHit[] = []
  try {
    const target = pingTarget(base, lab.childKey)
    const unkeyed = pingTarget(base, undefined)

    console.log(`isScopeCarrier(target) = ${isScopeCarrier(target)}`)
    console.log(`isScopeCarrier(base 裸 subject) = ${isScopeCarrier(base)}`)
    console.log(`carrierKeyOf(target) === childKey = ${carrierKeyOf(target) === lab.childKey}`)
    console.log(`carrierKeyOf(base 裸 subject) = ${String(carrierKeyOf(base))}`)
    console.log(`carrierKeyOf(unkeyed 载体) = ${String(carrierKeyOf(unkeyed))}`)
    console.log(`scopeChainOf(childKey) = [${chainLabels(lab, lab.childKey)}]（nearest first）`)
    console.log(`scopeChainOf(undefined) = ${scopeChainOf(undefined).length} 层`)
    console.log(`载体上能读 subject.label 吗 = ${'label' in target}`)

    assert(isScopeCarrier(target), 'scopeTarget() 的返回值是载体')
    assert(!isScopeCarrier(base), '裸 subject 不是载体')
    assert(carrierKeyOf(target) === lab.childKey, '载体带着目标 scope key')
    assert(carrierKeyOf(unkeyed) === undefined, '无 scope 的载体没有 key')
    assert(carrierKeyOf(base) === undefined, '非载体的 key 读出来是 undefined')
    assert(scopeChainOf(lab.childKey).length === 2, 'child 的链是两层')
    assert(scopeChainOf(lab.childKey)[0] === lab.childKey && scopeChainOf(lab.childKey)[1] === lab.parentKey, '链是 nearest first')
    assert(scopeChainOf(undefined).length === 0, '无 scope 的链为空')
    assert(!('label' in target), '载体不暴露 subject 的属性，subject 只在事件参数里')

    // [K10] 未打 tag 的监听器是「公共频道」：scopeOf(ctx) === undefined 时 filter
    // 直接放行——所以别把「没打 tag」当成「收不到」，它恰恰收得最全。
    // 未打 tag 的监听器：不管派发给哪个 scope，都该收到。
    const offs = [
      listen(lab.root, 'untagged', hits),
      listen(lab.parent.ctx, 'parent', hits),
      listen(lab.child.ctx, 'child', hits),
    ]
    for (const [key, route] of [[undefined, 'unkeyed'], [lab.parentKey, 'parent'], [lab.siblingKey, 'sibling']] as const) {
      hits.length = 0
      lab.root.emit(pingTarget(base, key), PING, base, route)
      console.log(`派发给 ${route.padEnd(7)} → ${hitLine(hits)}（untagged 在场=${hits.some((hit) => hit.listener === 'untagged')}）`)
      assert(hits.some((hit) => hit.listener === 'untagged'), `未打 tag 的监听器应当收到 ${route} 派发`)
    }

    // 无 key 的载体只放行未打 tag 的监听器。
    hits.length = 0
    lab.root.emit(pingTarget(base, undefined), PING, base, 'unkeyed')
    assert(hits.length === 1 && hits[0].listener === 'untagged', '无 scope 的派发只到未打 tag 的监听器')

    // [K11] `{ global: true }` 是显式逃生门：完全绕过过滤器（连底座 filter 也不看），
    // 业务里不推荐，但它是「这条缝可以被绕开」的事实证据。
    // { global: true } 是显式逃生门：完全绕过过滤器（连底座 filter 也不看）。
    let escaped = 0
    const offGlobal = lab.sibling.ctx.on(PING, () => { escaped += 1 }, { global: true })
    lab.root.emit(pingTarget(base, lab.childKey), PING, base, 'child')
    console.log(`sibling 上的 { global: true } 监听器收到子 scope 派发 = ${escaped === 1}`)
    assert(escaped === 1, '{ global: true } 监听器绕过 scope 过滤')
    await offGlobal()

    for (const off of offs) await off()
  } finally {
    await lab.dispose()
  }
}

// ── S4：scope ≠ isolate ─────────────────────────────────────────────────────
console.log('\n=== S4 对照 ctx.isolate()：服务可见性 vs 注册视图 ===')
{
  const pair = await createRealmPair()
  try {
    console.log(`服务名 = ${LAB_CONFIG}；realm A 的实现 tag = ${pair.configA.tag}，realm B 的实现 tag = ${pair.configB.tag}`)
    // 不写结论：注册成功与否、两份是否不同，都从刚拿到手的实现上算
    const bothRegistered = pair.configA !== undefined && pair.configB !== undefined
    const distinct = pair.configA.tag !== pair.configB.tag
    console.log(`两份实现同时注册成功 = ${bothRegistered}；它们确实是两份不同的实现 = ${distinct}（同一个 isolate 桶里第二次注册会直接冲突）`)
    console.log(`root 读 ${LAB_CONFIG} = ${String(pair.root.get(LAB_CONFIG))}`)
    assert(pair.configA.tag === 'realm-a' && pair.configB.tag === 'realm-b', '每个 realm 各一份实现')
    assert(pair.root.get(LAB_CONFIG) === undefined, 'realm 里的服务不出 realm')

    const scopedA = createScope(pair.realmA, {})
    const scopedB = createScope(pair.realmB, {})
    try {
      console.log(`realm A 下开的 scope 读到 = ${scopedA.ctx.get(LAB_CONFIG)?.tag}（没有新的一份，tag 原样透出）`)
      console.log(`realm B 下开的 scope 读到 = ${scopedB.ctx.get(LAB_CONFIG)?.tag}（没有新的一份，tag 原样透出）`)
      assert(scopedA.ctx.get(LAB_CONFIG)?.tag === 'realm-a', 'scope 不改变服务可见性：读到铸它的 realm 那一份')
      assert(scopedB.ctx.get(LAB_CONFIG)?.tag === 'realm-b', 'scope 不创建服务域：不同 realm 下的 scope 各读各的')

      let duplicated: Error | undefined
      try {
        await scopedA.ctx.plugin(LabConfig, 'scoped')
      } catch (error) {
        duplicated = error as Error
      }
      console.log(`在 scope 里再注册同名服务 → ${duplicated?.message ?? '(居然成功了)'}`)
      assert(duplicated !== undefined, 'scope 不隔离服务：同名服务必须与 realm 里的实现冲突')
      assert(/has been registered/.test(duplicated?.message ?? ''), '冲突由 cordis 服务存储报出')
    } finally {
      await scopedA.dispose()
      await scopedB.dispose()
    }
  } finally {
    await pair.dispose()
  }
}

console.log('\nSCOPE_OK')
