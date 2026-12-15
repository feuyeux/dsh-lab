/**
 * plain —— 对照行：有 Config，但没有 volatile 字段。
 *
 * `settings.describe()` 只投影 volatile 字段（`volatileForm()`，schema.ts:37-47）；
 * 一个 Config 里找不到任何 `.volatile()` 时 `volatileForm()` 返回 undefined，
 * 这一行就被整个跳过。它因此**不产生 namespace**——namespace 的第三个条件
 * （前两个是「profile 根 Include 的行」与「ACTIVE」）是「至少一个 volatile 字段」。
 *
 * @module d19-settings-demo/bundle/plain
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export const name = 'plain'

export const Config = z.object({
  label: z.string().default('plain'),
})

export interface Config {
  /** 普通字段：没有 volatile，所以整行不可经 settings 编辑。 */
  label: string
}

/** 什么都不做：这一行只作为 namespace 条件的反例存在。 */
export function apply(_ctx: Context, _config: Config): void {}
