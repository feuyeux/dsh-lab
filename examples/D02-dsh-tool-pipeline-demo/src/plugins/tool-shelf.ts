/**
 * tool-shelf —— 排序与呈现探针（cordis 插件形态）。
 *
 * 四个工具，注册顺序刻意写成「非字典序」：
 *   note_write → probe_zeta → note_read → probe_alpha
 * 这样才能证明 systemPrompt.assemble() 的顺序来自 toolOrder / 名字比较，
 * 而不是来自插件里的注册顺序。
 *
 * 呈现方式只用源码里真实存在的两类视图：
 *   - note_write 是 `card: 'diff'`（GenericCallView 之外的 DiffCallView / DiffResultView）；
 *   - note_read 是 `card: 'generic'`（GenericCallView / GenericResultView）；
 *   - probe_* 不声明呈现 → presentCall() 返回 undefined，由 UI 走默认卡片。
 *
 * 出题意图：给「排序」和「呈现」两个场景提供道具——注册顺序刻意非字典序，
 *   呈现方式覆盖 diff / generic / 省略三种走法，让学习者看到顺序与显示都来自声明而非实现细节。
 * 知识点锚点：[K8] presentation 纯投影（diff / generic / 省略回落）｜ [K9] 注册顺序刻意非字典序
 */
import { dirname } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'

export const name = 'tool-shelf'
export const inject = ['tools']

/** 三个探针工具共用的形状：回显一个标签与它的字符数。 */
function probe(toolName: string, label: string) {
  return defineTool({
    name: toolName,
    description: `${label}：排序探针，回显标签与字符数。`,
    parameters: {
      label: { type: 'string', required: true, description: '要回显的标签' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          label: { type: 'string', required: true },
          chars: { type: 'number', required: true },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: `${value.label} (${value.chars})` }],
    },
    async execute(args: unknown) {
      const { label: text } = args as { label: string }
      return { label: text, chars: text.length }
    },
  })
}

export function apply(ctx: Context): void {
  // ── 1. note_write：真实写文件，呈现为 diff 卡片 ─────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'note_write',
      description: '把一段文本写入指定路径（覆盖写），返回路径与字符数。',
      parameters: {
        path: { type: 'string', required: true, description: '绝对路径' },
        text: { type: 'string', required: true, description: '要写入的文本' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            path: { type: 'string', required: true },
            chars: { type: 'number', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: `已写入 ${value.path}（${value.chars} 字符）` }],
      },
      // [K8] 调用态呈现：这不是终端调用、而是要落盘的文件变更 → DiffCallView。
      // oldText 为 null 是本工具的真实语义（创建/覆盖都没有前像）。
      presentCall: args => {
        const { path, text } = args as { path: string; text: string }
        return {
          card: 'diff',
          title: `Write ${path}`,
          diffs: [{ path, oldText: null, newText: text }],
          locations: [{ path }],
        }
      },
      // [K8] 完成态呈现：DiffResultView。省略则 UI 会拿模型可见文本覆盖 diff 卡片。
      presentResult: (args, result) => {
        const { path, text } = args as { path: string; text: string }
        return {
          card: 'diff',
          title: `${result.isError ? '写入失败' : '已写入'} ${path}`,
          diffs: [{ path, oldText: null, newText: text }],
        }
      },
      async execute(args: unknown) {
        const { path, text } = args as { path: string; text: string }
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, text, 'utf8')
        return { path, chars: text.length }
      },
    }),
  )

  // ── 2. probe_zeta：不声明呈现，排在最前（toolOrder 把它提到首位）────────
  // [K9] 注册顺序刻意非字典序：只有这样才能证明 assemble() 的顺序不来自注册先后。
  ctx.tools.register(probe('probe_zeta', 'zeta'))

  // ── 3. note_read：真实读文件，呈现为 generic 卡片 ───────────────────────
  ctx.tools.register(
    defineTool({
      name: 'note_read',
      description: '读取指定路径的文本，返回正文与字符数。',
      parameters: {
        path: { type: 'string', required: true, description: '绝对路径' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            path: { type: 'string', required: true },
            text: { type: 'string', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      // [K8] 调用态呈现：读文件是 GenericCallView + kind:'read' + locations 跟随。
      presentCall: args => {
        const { path } = args as { path: string }
        return {
          card: 'generic',
          title: `Read ${path}`,
          kind: 'read',
          rawInput: { path },
          locations: [{ path, line: 1 }],
        }
      },
      // [K8] 完成态呈现：GenericResultView，title 换成完成态，content 重排成一行。
      presentResult: (args, result) => {
        const { path } = args as { path: string }
        return {
          card: 'generic',
          title: `${result.isError ? '读取失败' : '已读取'} ${path}`,
          content: result.content,
        }
      },
      async execute(args: unknown) {
        const { path } = args as { path: string }
        return { path, text: readFileSync(path, 'utf8') }
      },
    }),
  )

  // ── 4. probe_alpha ──────────────────────────────────────────────────────
  // [K8] 不声明呈现 → presentCall() 返回 undefined，UI 回落默认卡片。
  ctx.tools.register(probe('probe_alpha', 'alpha'))
}
