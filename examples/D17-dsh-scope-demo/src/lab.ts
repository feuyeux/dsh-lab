/**
 * 两级 scope 的实验台：root 上下文 + 父 / 子 / 兄弟三个 scope + 一个注册表。
 *
 * 层级关系只有一条（`bindScopeParent`）：
 *
 *   root（无 scope，global 层）
 *     └─ parent  ← parentKey
 *          ├─ child   ← childKey   （child.parent = parentKey，两级）
 *          └─ sibling ← siblingKey （同父，用来证明平级不互通）
 *
 * 注册的条目故意同名（`greet` 在 global / parent / child 各一份），
 * 事件监听器由场景自己挂。整个实验台 in-process：不 boot、不读 DSH_HOME。
 *
 * 出题意图：给 scope 两级实验台——root + 父/子/兄弟，让「向下继承」与「向上放行」
 *   两条方向相反的规则能被同一组 key 同时演示。key 用 `{}` 铸，演示的是 scope 的
 *   同一性只靠引用比较，不需要任何全局注册表。
 * 知识点锚点：[K8]（编号见 README「0 知识点清单」）
 *
 * @module dsh-lab/d17/lab
 */

import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Scope, ScopeKey } from '@deepseek-ai/dsh-scope'
import { PromptRegistry } from './registry.ts'

/** `createScopeLab()` 的全部把手。 */
export interface ScopeLab {
  /** 根上下文：没有 scope tag，注册落在 global 层。 */
  readonly root: Context
  /** 被测的注册表。 */
  readonly prompts: PromptRegistry
  /** 父 scope 的 key。 */
  readonly parentKey: ScopeKey
  /** 子 scope 的 key。 */
  readonly childKey: ScopeKey
  /** 与子 scope 同父的兄弟 scope 的 key。 */
  readonly siblingKey: ScopeKey
  /** 父 scope（两级里的第一级）。 */
  readonly parent: Scope
  /** 子 scope（两级里的第二级）。 */
  readonly child: Scope
  /** 兄弟 scope：和子 scope 平级。 */
  readonly sibling: Scope
  /** 逆序回收：子/兄弟 → 父 → root。 */
  dispose(): Promise<void>
}

/** 建实验台：三个 scope 各就位，global / parent / child 各注册一份同名 `greet`。 */
export function createScopeLab(): ScopeLab {
  const root = new Context()
  const prompts = new PromptRegistry()

  // [K8] scope key 是不透明对象：同一性靠引用比较，不靠字符串，也不需要全局注册表
  // ——三个 `{}` 就是三个天然不同的 scope key。
  const parentKey: ScopeKey = {}
  const childKey: ScopeKey = {}
  const siblingKey: ScopeKey = {}

  const parent = createScope(root, parentKey)
  // 第二级：建 scope 的同时把 key 接到父 key 上（options.parent）。
  const child = createScope(root, childKey, { parent: parentKey })
  const sibling = createScope(root, siblingKey, { parent: parentKey })

  prompts.named(root, 'greet', 'global greet')
  prompts.named(parent.ctx, 'greet', 'parent greet')
  prompts.named(child.ctx, 'greet', 'child greet')

  prompts.anonymous(parent.ctx, 'note', 'parent note')
  prompts.anonymous(child.ctx, 'note', 'child note')

  return {
    root,
    prompts,
    parentKey,
    childKey,
    siblingKey,
    parent,
    child,
    sibling,
    async dispose(): Promise<void> {
      await child.dispose()
      await sibling.dispose()
      await parent.dispose()
      await root.fiber.dispose()
    },
  }
}
