/**
 * env.ts —— 读本目录 .env（完全独立：不依赖根工程或任何 dotenv 包）。
 *
 * 规则与常见 dotenv 一致：KEY=VALUE 逐行解析，忽略空行与 # 注释，
 * 值两侧的成对引号剥掉（`KEY="a b"` 与 `KEY='a b'` 等价），
 * **不覆盖已存在的进程环境**（显式导出优先于文件）。
 *
 * 与 D15-dsh-chat-demo 的 loadDotEnv（src/cli/bin.ts）是同源副本，
 * 两边的解析行为必须一致（差异由根层 check:copies 守卫不了——刻意
 * 各自实现——所以这里把约定写成注释，改一边必须同步另一边）。
 *
 * 出题意图：让「环境变量从哪来」这件事只有一处实现。显式导出的进程变量优先于
 *   文件里的值——录制/演示时才能把 LLM_BASE_URL 钉回默认端点，而不用改 .env。
 * 知识点锚点：[K9] .env 不覆盖进程变量（编号见 README「0 知识点清单」）
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// [K9] .env 不覆盖进程变量：只有 process.env 里还没有的键才写入，
// 所以「显式导出的进程变量 > .env 文件 > 适配器默认值」这条优先级由这一行决定。
export function loadDotEnv(): void {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const file = resolve(root, '.env')
  if (!existsSync(file)) return
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
    if (process.env[key] === undefined) process.env[key] = value
  }
}