/**
 * word-count —— 最小工具插件（cordis 插件形态）。
 *
 * 三个约定：
 *   - name 只用于诊断/日志，不是工具名；
 *   - inject = ['tools'] 声明依赖，满足后 cordis 才调用 apply；
 *   - 注册是 effect-based 的：插件 fiber 销毁 → 工具自动反注册。
 *
 * 出题意图：给整篇示例一个最小的「真实工具」——它让脚本化 turn 能真调一次工具，
 *   从而在会话日志里留下 tool/call 与 tool/result 两条真实事件。
 * 知识点锚点：[K13] 自写插件也走声明式：patch 清单一行 + inject 依赖 + effect 注册
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'

export const name = 'tool-wordcount'
export const inject = ['tools']

export function apply(ctx: Context): void {
  // [K13] 自写插件也走声明式：inject 声明依赖（满足后 cordis 才调 apply），
  // 注册挂在调用方 fiber 的 effect 链上——整树 dispose 时工具自动反注册。
  ctx.tools.register(
    defineTool({
      name: 'word_count',
      description: '统计一段文本的单词数与字符数。',
      parameters: {
        text: { type: 'string', required: true, description: '要统计的文本' },
        caseSensitive: { type: 'boolean', description: '是否区分大小写（影响去重）' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            words: { type: 'number', required: true },
            chars: { type: 'number', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: `${value.words} 词 / ${value.chars} 字符` }],
      },
      async execute(args: unknown) {
        const { text, caseSensitive } = args as { text: string; caseSensitive?: boolean }
        const source = caseSensitive === true ? text : text.toLowerCase()
        const words = source.trim() === '' ? 0 : source.trim().split(/\s+/).length
        return { words, chars: text.length }
      },
    }),
  )
}