/**
 * telemetry-collector.ts —— 进程内的 loopback OTLP/HTTP collector（**本地** exporter）。
 *
 * 为什么需要一个真 HTTP 端点：`@deepseek-ai/dsh-otel` 的通道自带 SDK 传输
 * （`src/transport.ts` → OTLP HTTP log exporter），它只接受一个 `url`，不提供
 * "把记录交给我这个数组"的注入点。要既跑真通道、又不碰外网，就把目的地设成
 * 127.0.0.1 上的临时端口：真序列化、真 batching、真 HTTP，一条都省不掉，
 * 但没有一个字节离开本机，也不需要任何 key / token。
 *
 * 只实现 OTLP/JSON 的 `/v1/logs`（gzip 也收）：
 *   { resourceLogs: [ { resource, scopeLogs: [ { scope, logRecords: [...] } ] } ] }
 * 每条 logRecord 的 attributes 里，`sessionId` 与 `content` 是 dsh-otel 的
 * `SessionLogReporter` 固定写入的两个键（见上游 session-log.ts）。
 *
 * 出题意图：给通道一个**真的** HTTP 目的地——SDK 序列化、批处理、HTTP 传输与
 *   shutdown() drain 全都真跑一遍，却没有一个字节离开本机，也不需要任何 key。
 * 知识点锚点：[K15]（编号见 README「0 知识点清单」）
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { gunzipSync } from 'node:zlib'

/** 一条收到的 OTLP 请求（只留判据，不留原始字节）。 */
export interface CollectedRequest {
  readonly path: string
  readonly bytes: number
  readonly recordCount: number
}

/** 一条还原后的 session-log 记录。 */
export interface CollectedRecord {
  /** instrumentation scope 名（= 消费方给通道的 scope.name）。 */
  readonly scope: string
  /** resource 上的 `dsh.capture` 标记，用来区分"全量"与"截断"两个通道。 */
  readonly capture: string
  readonly eventName: string
  readonly sessionId: string
  /** 消费方自选的事件类型属性（本示例写入 `dsh.event.type`）。 */
  readonly eventType: string
  readonly content: string
}

type Json = Record<string, unknown>

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** 读 OTLP AnyValue：只关心 string / int / double / bool 四种标量。 */
function anyValue(value: unknown): string {
  const entry = asRecord(value)
  if (entry === undefined) return ''
  for (const key of ['stringValue', 'intValue', 'doubleValue', 'boolValue'] as const) {
    const raw = entry[key]
    if (typeof raw === 'string') return raw
    if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  }
  return ''
}

/** attributes 数组 → 普通字典。 */
function attributeMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of asArray(value)) {
    const entry = asRecord(item)
    const key = entry?.key
    if (typeof key !== 'string') continue
    out[key] = anyValue(entry?.value)
  }
  return out
}

/** 解码一条请求体：默认 identity，`content-encoding: gzip` 时先解压。 */
export function decodeOtlpBody(raw: Buffer, encoding: string | undefined): string {
  return (encoding ?? '').includes('gzip') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')
}

/**
 * 把一条 OTLP/JSON 请求摊平成记录（纯函数，测试可直接喂合成载荷）。
 * 只读本示例关心的四个字段：scope 名、resource 上的 `dsh.capture`、
 * `eventName`、attributes 里的 `sessionId` 与 `content`。
 * @param payload - 已 JSON.parse 的请求体。
 * @returns 摊平后的记录；不认识的字段一律忽略。
 */
export function flattenOtlpPayload(payload: unknown): CollectedRecord[] {
  const out: CollectedRecord[] = []
  const root = asRecord(payload)
  if (root === undefined) return out
  for (const resourceLog of asArray(root.resourceLogs)) {
    const resourceEntry = asRecord(resourceLog)
    if (resourceEntry === undefined) continue
    const resource = asRecord(resourceEntry.resource)
    const capture = attributeMap(resource?.attributes)['dsh.capture'] ?? ''
    for (const scopeLog of asArray(resourceEntry.scopeLogs)) {
      const scopeEntry = asRecord(scopeLog)
      if (scopeEntry === undefined) continue
      const scope = asRecord(scopeEntry.scope)
      const scopeName = typeof scope?.name === 'string' ? scope.name : ''
      for (const logRecord of asArray(scopeEntry.logRecords)) {
        const record = asRecord(logRecord)
        if (record === undefined) continue
        const attributes = attributeMap(record.attributes)
        const body = asRecord(record.body)
        out.push({
          scope: scopeName,
          capture,
          eventName: typeof record.eventName === 'string' ? record.eventName : '',
          sessionId: attributes['session.id'] ?? attributes.sessionId ?? '',
          eventType: attributes['dsh.event.type'] ?? '',
          content: attributes.content ?? (typeof body?.stringValue === 'string' ? body.stringValue : ''),
        })
      }
    }
  }
  return out
}

/** 本机 loopback collector：`start()` 后取 `url` 交给通道，读完记录再 `close()`。 */
export class LoopbackCollector {
  private readonly receivedRequests: CollectedRequest[] = []
  private readonly receivedRecords: CollectedRecord[] = []

  private constructor(private readonly server: Server) {}

  /**
   * 在 127.0.0.1 上监听一个临时端口（端口由内核分配，不打印、不硬编码）。
   * @returns 已就绪的 collector。
   */
  static async start(): Promise<LoopbackCollector> {
    // [K15] 只监听回环地址、端口由内核分配（不打印、不硬编码）：
    // 真传输跑一遍，但不占外部端口，也碰不到外网。
    const collector = new LoopbackCollector(createServer((request, response) => {
      collector.handle(request, response)
    }))
    await new Promise<void>((resolve, reject) => {
      collector.server.once('error', reject)
      collector.server.listen(0, '127.0.0.1', () => { resolve() })
    })
    return collector
  }

  /** OTLP/HTTP logs 目的地：只在本机回环地址上。 */
  get url(): string {
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('collector 尚未监听')
    return `http://127.0.0.1:${address.port}/v1/logs`
  }

  get requests(): readonly CollectedRequest[] {
    return this.receivedRequests
  }

  get records(): readonly CollectedRecord[] {
    return this.receivedRecords
  }

  /** 关闭监听并等待既有连接结束。 */
  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close(error => { error === undefined ? resolve() : reject(error) })
    })
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      try {
        const body = decodeOtlpBody(Buffer.concat(chunks), request.headers['content-encoding'])
        const records = flattenOtlpPayload(JSON.parse(body))
        this.receivedRecords.push(...records)
        this.receivedRequests.push({ path: request.url ?? '', bytes: Buffer.byteLength(body), recordCount: records.length })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{}')
      } catch (error) {
        this.receivedRequests.push({ path: request.url ?? '', bytes: 0, recordCount: 0 })
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: String(error) }))
      }
    })
  }


}
