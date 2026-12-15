/**
 * probe-tools —— 探针工具集，函数体记录执行顺序。
 *
 * 护栏断言的关键证据在这里产生：每个工具函数体开始时检查「护栏日志是否已经
 * 写出」（guardrailLines 由 index.ts 的 stdout 包装器填充），并把执行事实记进
 * bodyOrder——被拦截的工具绝不应出现在 bodyOrder 里。
 *
 * 后两组探针服务于 guard 组的另外两个策略：
 *   - `demo_budget_over` / `demo_budget_under`：函数体时长完全相同，只有声明的
 *     `timeoutMs` 不同（25ms / 250ms），用来把「超时」的原因锁死为预算本身；
 *   - `demo_alt`：与 `demo_echo` 不同的工具名，用来演示重复调用链在换工具时重置。
 *
 * 出题意图：提供「会自己作证」的探针——每个函数体在第一行查护栏日志是否已在场，
 *   并把执行事实记进共享通道；预算探针的函数体时长恒定，唯一变量是声明的
 *   timeoutMs，所以「超时」的原因被锁死为预算本身。
 * 知识点锚点（编号与 README「0 知识点清单」一一对应，可全文搜 `[K`）：
 *   [K13] 证据链完全离线
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'

export const name = 'probe-tools'
export const inject = ['tools']

import {
  BUDGET_BODY_MS,
  bodyOrder,
  bodySawGuardrail,
  budgetEvidence,
  guardrailLines,
} from '../seam.ts'

function markBody(tool: string): void {
  // [K13] 证据链完全离线：函数体第一行就查「护栏日志是否已写出」——日志先于
  // 函数体、被拦的调用函数体从未执行，这两条断言都由这一行支撑。
  bodySawGuardrail[tool] = guardrailLines.some(line => line.includes(`tool=${tool}`))
  bodyOrder.push(tool)
}

/**
 * 协作式等待：睡满 `ms` 或被 `signal` 取消，先到者结算。
 * @param ms - 函数体的目标时长。
 * @param signal - 执行器传下来的取消信号。
 * @returns 是否被取消（false 表示睡满了）。
 */
function waitOrAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(true)
      return
    }
    let timer: ReturnType<typeof setTimeout>
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(false)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function apply(ctx: Context): void {
  ctx.tools.register(
    defineTool({
      name: 'demo_echo',
      description: '回显文本；参数里的敏感键用于验证护栏脱敏。',
      parameters: {
        text: { type: 'string', required: true, description: '要回显的文本' },
        apiKey: { type: 'string', description: '敏感键（应被脱敏）' },
        authorization: { type: 'string', description: '敏感键（应被脱敏）' },
        maxTokens: { type: 'number', description: '预算字段（不应被 token 规则误伤）' },
      },
      output: {
        schema: { type: 'object', properties: { echo: { type: 'string', required: true } }, additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: `echo: ${value.echo}` }],
      },
      async execute(args: unknown) {
        markBody('demo_echo')
        return { echo: (args as { text: string }).text }
      },
    }),
  )

  // 复读对照工具：与 demo_echo 的参数形状相同，只有工具名不同——重复链按
  // (工具名, 规范化参数) 作键，换工具即换键，所以它能演示「换工具后不提醒」。
  ctx.tools.register(
    defineTool({
      name: 'demo_alt',
      description: '复读探针：与 demo_echo 参数同形、工具名不同，用于演示重复链在换工具时重置。',
      parameters: {
        text: { type: 'string', required: true, description: '要回显的文本' },
      },
      output: {
        schema: { type: 'object', properties: { echo: { type: 'string', required: true } }, additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: `alt: ${value.echo}` }],
      },
      async execute(args: unknown) {
        markBody('demo_alt')
        return { echo: (args as { text: string }).text }
      },
    }),
  )

  // 预算探针：函数体时长相同（BUDGET_BODY_MS），唯一差别是声明的 timeoutMs。
  // 25ms < 60ms → 截止时间先到；250ms > 60ms → 函数体先跑完。
  for (const spec of [
    { name: 'demo_budget_over', timeoutMs: 25 },
    { name: 'demo_budget_under', timeoutMs: 250 },
  ] as const) {
    ctx.tools.register(
      defineTool({
        name: spec.name,
        description: `预算探针：声明 timeoutMs=${spec.timeoutMs}，函数体固定睡 ${BUDGET_BODY_MS}ms 并协作响应 exec.signal。`,
        timeoutMs: spec.timeoutMs,
        parameters: {},
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false },
          render: () => [{ type: 'text', text: `${spec.name} body ran` }],
        },
        async execute(_args: unknown, exec: ToolRunContext) {
          const startedAt = Date.now()
          const sawAbort = await waitOrAbort(BUDGET_BODY_MS, exec.signal)
          budgetEvidence[spec.name] = { bodyMs: Date.now() - startedAt, sawAbort }
          markBody(spec.name)
          return { ok: true }
        },
      }),
    )
  }

  for (const tool of ['demo_danger', 'demo_shell', 'demo_ask', 'demo_cancel', 'demo_guarded'] as const) {
    ctx.tools.register(
      defineTool({
        name: tool,
        description: `策略探针：${tool}。`,
        parameters: {
          command: { type: 'string', description: '可选命令文本（用于危险模式匹配）' },
        },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false },
          render: () => [{ type: 'text', text: `${tool} body ran` }],
        },
        async execute() {
          markBody(tool)
          return { ok: true }
        },
      }),
    )
  }
}