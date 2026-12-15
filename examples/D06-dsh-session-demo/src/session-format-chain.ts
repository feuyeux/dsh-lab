/**
 * session-format-chain —— 把「v0 物理日志」逐级升到当前 v4 的纯函数。
 *
 * 会话格式是**代际**（generation）而不是一个大版本号：磁盘上的文件名
 * `session.jsonl`（v0）、`session.v1.jsonl` … `session.v4.jsonl` 各自是一代，
 * 每一代由 `dsh-session-format-*` 里的一个「相邻迁移」（adjacent migration）负责，
 * 且**只负责相邻一级**。恢复一个 v0 日志 = 解码 v0 + 依次跑 v0→v1→v2→v3→v4。
 *
 * 本文件只用这些包公开的接缝：
 *   - `SessionFormatCodec.createDecoder()` 逐行解码某一代物理日志；
 *   - `SessionFormatMigration.migrateHeader()/createStage()/validateTargetHeader()`
 *     负责一级迁移（stage 是**流式**的：一条源事件进、零到多条目标事件出）；
 *   - `SessionFormatEventCollector` 把流式输出收回数组，方便打印与断言。
 *
 * 与「一次编排」的关系：`createSessionFormatCatalogWithChildren([]).createRestore()`
 * 会把同一条链自动串起来（持久化后端读盘走的就是它）。`restoreOnce()` 用它做
 * 交叉校验：手工逐级跑出来的事件流必须与官方编排逐条相同。
 *
 * 出题意图：把「格式是代际的」这件事变成一条可跑的链——每一级只负责相邻一级迁移，
 *   事件数在链上可以增减（26 → 26 → 16 → 17 → 17），所以「迁移后条数不变」是错的直觉。
 * 知识点锚点：[K7] 一代一个相邻迁移，链上事件数不单调 ｜
 *   [K8] v3→v4 必须绑定子会话事实 ｜ [K9] 官方一次编排与手工逐级必须逐条相同
 *
 * @module dsh-session-demo/session-format-chain
 */
import { SessionFormatEventCollector } from '@deepseek-ai/dsh-session-format'
import type { SessionFormatEvent, SessionFormatArtifact, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { releasedV0SessionFormatCodec, sessionFormatV0ToV1 } from '@deepseek-ai/dsh-session-format-v0-to-v1'
import { sessionFormatV1ToV2 } from '@deepseek-ai/dsh-session-format-v1-to-v2'
import { sessionFormatV2ToV3 } from '@deepseek-ai/dsh-session-format-v2-to-v3'
import {
  createSessionFormatV3ToV4,
  restoreReleasedV4Artifact,
} from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { createSessionFormatCatalogWithChildren } from '@deepseek-ai/dsh-session-format-catalog'
import { KNOWN_SESSION_EVENT_TYPES, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'

/** 一级迁移的可打印观察点。 */
export interface ChainLevel {
  /** 源代际版本号。 */
  readonly from: number
  /** 目标代际版本号（= from + 1，相邻迁移恒为 +1）。 */
  readonly to: number
  /** 迁移后 header.version（应等于 to）。 */
  readonly headerVersion: number
  /** 迁移前事件数。 */
  readonly eventsBefore: number
  /** 迁移后事件数。 */
  readonly eventsAfter: number
  /** 迁移后的事件类型分布，例如 `assistant/chunk×5`。 */
  readonly typesAfter: readonly string[]
}

/** 整条链的结果。 */
export interface ChainWalk {
  /** 样本 header 里写的代际版本号（v0 样本是 0）。 */
  readonly storedVersion: number
  /** 本次构建写出的当前代际版本号（rc.5 是 4）。 */
  readonly currentVersion: number
  /** 物理行数（不含 header 行）。 */
  readonly sourceRows: number
  /** 物理解码得到的事件数（v0 的 assistant/chunk 是一条一事件）。 */
  readonly sourceEventCount: number
  /** 精确的继承前缀长度（非 fork 会话为 0）。 */
  readonly inheritedEventCount: number
  /** 逐级观察点，长度 = currentVersion - storedVersion。 */
  readonly levels: readonly ChainLevel[]
  /** 最终 artifact：header 已是当前版本。 */
  readonly artifact: SessionFormatArtifact
}

/** 一行一个 JSON 记录：首行是 header，其后是事件行。 */
export interface SessionRows {
  readonly header: unknown
  readonly rows: readonly unknown[]
}

/** 把 JSONL 文本拆成 header + 事件行（保持原始行序）。 */
export function parseSessionRows(text: string): SessionRows {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  const [head, ...rest] = lines
  if (head === undefined) throw new Error('会话日志样本为空')
  return { header: JSON.parse(head) as unknown, rows: rest.map(line => JSON.parse(line) as unknown) }
}

/** 事件类型直方图，保持首次出现顺序（打印用）。 */
export function typeHistogram(events: readonly { readonly type: string }[]): string[] {
  const counts = new Map<string, number>()
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1)
  return [...counts].map(([type, count]) => `${type}×${count}`)
}

/** 只解码某一代物理日志（不做迁移）：返回 header、事件与继承前缀。 */
export function decodeGeneration(headerValue: unknown, rows: readonly unknown[]): {
  header: SessionFormatHeader
  events: SessionFormatEvent[]
  inheritedEventCount: number
} {
  const decoder = releasedV0SessionFormatCodec.createDecoder(headerValue, 'strict')
  const collector = new SessionFormatEventCollector()
  for (const row of rows) decoder.decodeRow(row, collector)
  const inheritedEventCount = decoder.finish(collector)
  return { header: decoder.header, events: collector.values, inheritedEventCount }
}

/**
 * 逐级跑完整条链。每一级都单独创建 stage，因此可以逐级打印版本号与事件数变化。
 * @param headerValue - 样本首行的物理 header。
 * @param rows - 样本的物理事件行。
 * @returns 每级观察点 + 最终 v4 artifact。
 */
export function walkMigrationChain(headerValue: unknown, rows: readonly unknown[]): ChainWalk {
  const decoded = decodeGeneration(headerValue, rows)
  let header = decoded.header
  let events = decoded.events
  let inheritedEventCount = decoded.inheritedEventCount
  // v3→v4 这一级必须绑定「历史子会话事实」：空数组是显式声明「没有子会话」。
  // 未绑定的 sessionFormatV3ToV4 会直接 refuse，见 README 的差异记录。
  // [K8] 最后一级的默认声明会拒绝迁移：必须用 createSessionFormatV3ToV4(children) 绑定子会话事实，
  // 空数组也算显式声明——这一级选错边，链就走不通。
  const edges = [sessionFormatV0ToV1, sessionFormatV1ToV2, sessionFormatV2ToV3, createSessionFormatV3ToV4([])]
  const levels: ChainLevel[] = []
  // [K7] 会话格式是代际的：磁盘上的文件名就是代际，一代一个相邻迁移包、只负责 vN → v(N+1)。
  // stage 是流式的（一条源事件进、零到多条目标事件出），所以链上事件数不单调。
  for (const [index, edge] of edges.entries()) {
    if (header.version !== edge.fromVersion) {
      throw new Error(`迁移链断档：v${header.version} 没有对应的 v${edge.fromVersion}→v${edge.toVersion} 一级`)
    }
    const targetHeader = edge.migrateHeader(header)
    edge.validateTargetHeader(targetHeader)
    const stage = edge.createStage({
      sourceHeader: header,
      targetHeader,
      sourceInheritedEventCount: inheritedEventCount,
      sourceKind: index === 0 ? 'decoded' : 'transformed',
    })
    const collector = new SessionFormatEventCollector()
    for (const event of events) stage.transformEvent(event, collector)
    inheritedEventCount = stage.finish(collector)
    levels.push({
      from: edge.fromVersion,
      to: edge.toVersion,
      headerVersion: targetHeader.version,
      eventsBefore: events.length,
      eventsAfter: collector.values.length,
      typesAfter: typeHistogram(collector.values),
    })
    header = targetHeader
    events = collector.values
  }
  return {
    storedVersion: decoded.header.version,
    currentVersion: SESSION_FORMAT_VERSION,
    sourceRows: rows.length,
    sourceEventCount: decoded.events.length,
    inheritedEventCount,
    levels,
    artifact: { header, inheritedEventCount, events },
  }
}

/**
 * 官方「一次编排」：`createSessionFormatCatalogWithChildren([])` 把同一条链串起来，
 * 并跑当前格式的全部校验（`validation: 'current'`）。持久化后端读盘用的就是这条路径。
 * @param headerValue - 样本首行的物理 header。
 * @param rows - 样本的物理事件行。
 * @returns 当前格式 artifact。
 */
export function restoreOnce(headerValue: unknown, rows: readonly unknown[]): SessionFormatArtifact {
  // [K9] 交叉校验：官方「一次编排」把同一条链自动串起来（持久化后端读盘走的就是它）。
  // 手工逐级跑的结果必须与它逐条相同——否则说明手工路径漏了某一级或某条校验器。
  const catalog = createSessionFormatCatalogWithChildren([])
  const restore = catalog.createRestore(headerValue, { recovery: 'strict', validation: 'current' })
  for (const row of rows) restore.decodeRow(row)
  return restore.finish()
}

/**
 * 用 v4 关系校验器再验一遍（header、信封、消息角色、继承前缀）。
 * @param artifact - 逐级迁移得到的 artifact。
 * @returns 同一个 artifact（校验通过）。
 */
export function validateCurrentArtifact(artifact: SessionFormatArtifact): SessionFormatArtifact {
  return restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)
}
