/**
 * PromptRegistry —— 一个最小的 scope-aware 注册表。
 *
 * 它只做三件事，正是 `ScopedLayers` 对外承诺的三件事：
 *   1. 读不建层：`merge()` / `chainLayers()` 只读已存在的层；
 *   2. 写按 context 归档：`effect(ctx, …)` 用 `scopeOf(ctx)` 决定这次注册落在
 *      global 层还是某个 exact-scope 层；
 *   3. 读按 scope 链合成：global → 最远祖先 → … → 本 scope，后写的覆盖先写的，
 *      于是「nearest wins」，而各层自己的表从不被改写。
 *
 * 出题意图：scope 的注册视图容易被想成「一棵 scope 树上的注册表」。这里用一个
 *   最小注册表把三件事拆开给学习者看：写落在哪一层由 `scopeOf(ctx)` 决定、读时
 *   沿父链合成、回收随 fiber 走。最后由 `src/isolate.ts` 对照一句——scope 不碰
 *   服务存储，别把它当 isolate 用。
 * 知识点锚点：[K1] [K3] [K4] [K5] [K6] [K7]（编号见 README「0 知识点清单」）
 *
 * @module dsh-lab/d17/registry
 */

import type { Context } from '@deepseek-ai/cordis'
import { AnonymousEntries, NamedEntries, ScopedLayers } from '@deepseek-ai/dsh-scope'
import type { ScopeKey, ScopeLayer } from '@deepseek-ai/dsh-scope'

/** 一条可注册的文本片段。`name` 是命名表的键，`body` 是唯一被读到的内容。 */
export interface Fragment {
  readonly name: string
  readonly body: string
}

/**
 * 一层贡献：命名表 + 匿名表。
 *
 * 命名表不允许重名（同名要么在别的层，要么换名），匿名表允许完全相同的值各算一份。
 * `isEmpty()` 同时覆盖两张表：只要还有一条贡献，这层就不能被回收。
 */
export class PromptTable implements ScopeLayer {
  /** 这一层归属的 scope；`undefined` 即 context-global 层。 */
  readonly scope: ScopeKey | undefined

  /** 命名表：`insert(name, value)`，同层重名抛错。 */
  readonly named: NamedEntries<Fragment>

  /** 匿名表：`append(value)`，相等的值仍是两次独立注册。 */
  readonly anon = new AnonymousEntries<Fragment>()

  constructor(scope: ScopeKey | undefined) {
    this.scope = scope
    const owner = scope === undefined ? 'global 层' : 'scope 层'
    // [K4] 同名不是冲突：只有往**同一层**再插一次才报错。
    // 落在不同 scope 层的同名条目各算一份，读的时候由 merge() 合成（nearest wins）。
    this.named = new NamedEntries<Fragment>((name) => new Error(
      `prompt "${name}" 已在本层注册（${owner}）；同名条目只有落在不同 scope 层才允许共存`,
    ))
  }

  /** 两张表都空才算空层。 */
  isEmpty(): boolean {
    return this.named.isEmpty() && this.anon.isEmpty()
  }
}

/**
 * 一个只认 scope 的注册表：`ScopedLayers<PromptTable>` 的薄封装。
 *
 * 它不监听 `internal/service`，也不碰 cordis 的服务存储——scope 只影响这张表
 * 的**可见性与归属**，不影响任何服务的注册。这一点在 `src/isolate.ts` 里对着
 * `ctx.isolate()` 再讲一遍。
 */
// [K3] scope 不碰服务存储：这张表只按 scopeOf(ctx) 归档，服务可见性由 cordis 的
// isolate 桶决定——在 scope 里注册同名服务仍会撞上 realm 里的实现（见 src/isolate.ts）。
export class PromptRegistry {
  /** 底下那一层：global 层 + 懒创建的 exact-scope 层。 */
  readonly layers: ScopedLayers<PromptTable>

  private revisionCount = 0

  constructor() {
    this.layers = new ScopedLayers<PromptTable>(
      (scope) => new PromptTable(scope),
      () => { this.revisionCount += 1 },
    )
  }

  /**
   * 注册/注销次数。`ScopedLayers.effect()` 每次落账和每次回收都会调一次
   * `onChange`，所以它单调递增——这就是宿主重新合成 prompt 的信号。
   */
  // [K7] revision 单调递增：ScopedLayers.effect() 每次落账与每次回收都调一次
  // onChange，所以它只增不减——宿主据此知道「该重新合成 prompt 了」。
  get revision(): number {
    return this.revisionCount
  }

  /**
   * 往 `ctx` 所属的层插入一条命名条目。
   * @param ctx - 决定可见性与所有权的上下文；`scopeOf(ctx)` 决定落在哪一层。
   * @param name - 层内唯一的名字。
   * @param body - 片段正文。
   * @returns 只撤销这一条注册的幂等 disposer（由 `ctx.effect` 持有）。
   */
  // [K6] 注册是 effect：写与回收是同一个 fiber 的两面——layers.effect() 把这次
  // 落账包进 ctx.effect，dispose 时自动撤销，撤完这层空了才删层。
  named(ctx: Context, name: string, body: string): () => void {
    return this.layers.effect(
      ctx,
      (table) => table.named.insert(name, { name, body }),
      { label: `prompt:${name}` },
    )
  }

  /**
   * 往 `ctx` 所属的层追加一条匿名条目（同值可重复注册）。
   * @param ctx - 决定可见性与所有权的上下文。
   * @param name - 便于阅读的标签，不是键。
   * @param body - 片段正文。
   * @returns 只撤销这一次 append 的幂等 disposer。
   */
  anonymous(ctx: Context, name: string, body: string): () => void {
    return this.layers.effect(
      ctx,
      (table) => table.anon.append({ name, body }),
      { label: `note:${name}` },
    )
  }

  /**
   * 以某个 scope 的视角解析一个名字。
   * @param scope - 视角 scope；`undefined` 只看 global 层。
   * @param name - 命名表中的键。
   * @returns 生效的片段正文，或 `undefined`。
   */
  // [K1] 注册视图是「沿父链合成、nearest wins」：merge() 先放 global 层，
  // 再按 chainLayers()（最远祖先在前、本 scope 最后）逐层 set——后写覆盖先写，
  // 各层自己的表一个字节都不改，父也看不到子。
  resolve(scope: ScopeKey | undefined, name: string): string | undefined {
    return this.layers.merge(scope, (table) => table.named).get(name)?.body
  }

  /**
   * 以某个 scope 的视角列出所有生效的命名片段，保持插入顺序。
   * @param scope - 视角 scope；`undefined` 只看 global 层。
   * @returns 合成后的片段列表（跨层同名只留最近的一层）。
   */
  visible(scope: ScopeKey | undefined): Fragment[] {
    return [...this.layers.merge(scope, (table) => table.named).values()]
  }

  /**
   * 沿 scope 链收集匿名条目，最远祖先在前、本 scope 在后。
   *
   * 匿名表没有键，`merge()` 用不上；消费者要继承祖先的匿名贡献时自己按链拼。
   * @param scope - 视角 scope；`undefined` 得到空列表。
   * @returns 祖先在前、自己在后的匿名片段。
   */
  // [K5] 匿名条目不参与 merge：merge() 靠名字去重，匿名表没有键。
  // 要继承祖先的匿名贡献，消费者得自己沿 chainLayers 拼（下面 notes() 就是）。
  notes(scope: ScopeKey | undefined): Fragment[] {
    return this.layers
      .chainLayers(scope)
      .flatMap((table) => [...table.anon.values()])
  }

  /**
   * 只看某一个 scope **自己**的那一层（不沿链、不创建）。
   * @param scope - exact scope key。
   * @returns 已存在的层，或 `undefined`。
   */
  exact(scope: ScopeKey): PromptTable | undefined {
    return this.layers.peek(scope)
  }
}
