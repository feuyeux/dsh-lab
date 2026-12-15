/**
 * acp-transport.ts —— ACP 的**离线对端**：一条内存管道 + 一个手写的 JSON-RPC 客户端。
 *
 * 为什么自己写：`@deepseek-ai/dsh-acp` 的 `Config.stream` 是一个「消息级」双向流
 * （`{ readable: ReadableStream<消息>, writable: WritableStream<消息> }`），生产上由
 * `ndJsonStream(process.stdout, process.stdin)` 从 stdio 造出来。示例要把 stdio 换成
 * 内存管道，就必须回答两个问题：**字节怎么切行**、**请求怎么按 id 对响应**。
 * 这两个问题各写十来行就能答完，比引入一个只在演示里用的客户端包更直白——它同时
 * 就是「ACP wire 是 newline-delimited JSON-RPC 2.0」这句话的可运行证据。
 *
 * 管道两端：
 *
 *   client（本文件的 {@link AcpClient}）── 字节：`{"jsonrpc":"2.0",…}\n`
 *     │  {@link LineDecoder} 切行 + 解析
 *     ▼
 *   server（dsh-acp）── 消息对象：`app.connect(stream)` 直接吃
 *
 * 没有 socket、没有子进程、没有 key：整条 ACP 握手都在同一个进程里跑完。
 *
 * 出题意图：把「ACP 的 wire 是什么」变成可运行代码——字节怎么切行、请求怎么按 id
 *   对响应，各写十来行，让学习者看到 ACP 只是 newline-delimited JSON-RPC 2.0。
 * 知识点锚点：[K12]（编号见 README「0 知识点清单」）
 */

/** 一帧 JSON-RPC 消息（ACP 的载荷形状，避免示例依赖 SDK 的类型包）。 */
export type JsonRpcMessage = Record<string, unknown>

/** dsh-acp 的 `Config.stream` 形状：两个流的方向都站在**服务端**视角。 */
export interface AcpMessageStream {
  /** 服务端读到的入站消息（客户端 → 服务端）。 */
  readonly readable: ReadableStream<JsonRpcMessage>
  /** 服务端写出的出站消息（服务端 → 客户端）。 */
  readonly writable: WritableStream<JsonRpcMessage>
}

/**
 * 增量 NDJSON 行解码器：一次 `push` 可能拿到半行、几行、或一行被切进两次读取。
 *
 * 真实的 stdio 上这两种情况都会发生（管道按 64 KiB 块交付，不看 JSON 边界），
 * 所以「按 chunk 直接 JSON.parse」是错的；这里把残行留在缓冲里，只在见到 `\n`
 * 时交付。空白行（心跳/多余换行）丢弃。
 */
export class LineDecoder {
  // [K12] ACP 的 wire 是 newline-delimited JSON-RPC 2.0：管道按块交付、不看 JSON
  // 边界，所以残行必须留在缓冲里，只在见到 \n 时才交付整行。
  private buffered = ''
  private readonly decoder = new TextDecoder()

  /**
   * 吃一段字节，交出**已经完整**的那些行。
   * @param chunk - 任意切分的字节块。
   * @returns 本次凑齐的整行（已去空白，空行不在其中）。
   */
  push(chunk: Uint8Array): string[] {
    // stream: true 让跨块的 UTF-8 序列也能正确拼回（多字节字符可能被切开）。
    this.buffered += this.decoder.decode(chunk, { stream: true })
    const lines: string[] = []
    let index = this.buffered.indexOf('\n')
    while (index >= 0) {
      const line = this.buffered.slice(0, index).trim()
      this.buffered = this.buffered.slice(index + 1)
      if (line !== '') lines.push(line)
      index = this.buffered.indexOf('\n')
    }
    return lines
  }

  /**
   * 收尾：交付没有以换行结尾的最后半行（EOF 前的残帧）。
   * @returns 最后一行，或空串（缓冲区里没有内容）。
   */
  flush(): string {
    const rest = (this.buffered + this.decoder.decode()).trim()
    this.buffered = ''
    return rest
  }
}

/** 把一条消息编码成 ACP 的线上形态：一行 JSON 加换行。 */
export function encodeMessage(message: JsonRpcMessage): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(message) + '\n')
}

/** 一次请求的失败：JSON-RPC 的 error 对象（code/message/data），不是异常栈。 */
export class JsonRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(`${code}: ${message}`)
    this.name = 'JsonRpcError'
  }
}

/** 客户端侧的请求参数（对端是 dsh-acp，方法名由 ACP 规范定）。 */
export interface AcpRequestOptions {
  /** 等响应的上限（毫秒）；超时抛错而不是永远挂着。 */
  timeoutMs?: number
}

/**
 * ACP 客户端：在内存字节流上发 JSON-RPC 请求、按 id 收响应。
 *
 * 只实现演示要用的部分：请求/响应、错误归一、通知丢弃。没有重连、没有批处理、
 * 没有 `fs/*` 反向请求——那些是真实客户端（编辑器、`dsh-subagent-acp`）的事。
 */
export class AcpClient {
  private readonly lines = new LineDecoder()
  private readonly pending = new Map<number, {
    resolve: (value: JsonRpcMessage) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  private nextId = 1
  private pumping: Promise<void> | undefined
  private readonly notifications: JsonRpcMessage[] = []

  constructor(
    private readonly inbound: ReadableStream<Uint8Array>,
    private readonly outbound: WritableStream<Uint8Array>,
  ) {}

  /** 服务端主动发来的通知（`session/update` 等，没有 id）。 */
  get receivedNotifications(): readonly JsonRpcMessage[] {
    return this.notifications
  }

  /**
   * 发一条请求并等它的响应。
   * @param method - ACP 方法名（`initialize`、`session/new`、…）。
   * @param params - 方法参数；`undefined` 时整条 `params` 省略。
   * @param options - 超时上限。
   * @returns 响应里的 `result`。
   * @throws {JsonRpcError} 对端回了 `error`；{@link Error} 超时或流提前结束。
   */
  async request(method: string, params?: unknown, options: AcpRequestOptions = {}): Promise<JsonRpcMessage> {
    this.pumping ??= this.pump()
    const id = this.nextId++
    const timeoutMs = options.timeoutMs ?? 15_000
    const response = new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP ${method} 超时（${timeoutMs}ms 内没有响应）`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
    })
    const writer = this.outbound.getWriter()
    try {
      await writer.write(encodeMessage({
        jsonrpc: '2.0',
        id,
        method,
        ...params === undefined ? {} : { params },
      }))
    } finally {
      writer.releaseLock()
    }
    return await response
  }

  /** 主动收尾出站流（相当于客户端断开连接）。 */
  async close(): Promise<void> {
    try {
      await this.outbound.close()
    } catch {
      // 已经关过 / 对端先断：收尾不制造二次失败。
    }
  }

  /** 读循环：把字节切成行、解析、按 id 派发；通知留在 {@link receivedNotifications}。 */
  private async pump(): Promise<void> {
    const reader = this.inbound.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        for (const line of this.lines.push(value)) this.dispatch(line)
      }
      const rest = this.lines.flush()
      if (rest !== '') this.dispatch(rest)
    } catch {
      // 管道被对端 abort：下面的 pending 清理会把失败交给等待者。
    } finally {
      reader.releaseLock()
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer)
        this.pending.delete(id)
        waiter.reject(new Error('ACP 连接已关闭，响应不会再来'))
      }
    }
  }

  /** 一条已解析的行：响应交给等待者，通知留档，其他忽略。 */
  private dispatch(line: string): void {
    let message: JsonRpcMessage
    try {
      message = JSON.parse(line) as JsonRpcMessage
    } catch {
      return
    }
    const id = message.id
    if (typeof id !== 'number') {
      this.notifications.push(message)
      return
    }
    const waiter = this.pending.get(id)
    if (waiter === undefined) return
    this.pending.delete(id)
    clearTimeout(waiter.timer)
    const error = message.error
    if (error !== undefined && error !== null && typeof error === 'object') {
      const { code, message: text, data } = error as { code?: unknown; message?: unknown; data?: unknown }
      waiter.reject(new JsonRpcError(
        typeof code === 'number' ? code : -32603,
        typeof text === 'string' ? text : '未知的 JSON-RPC 错误',
        data,
      ))
      return
    }
    waiter.resolve((message.result ?? {}) as JsonRpcMessage)
  }
}

/** 一条内存 ACP 链路：服务端消息流 + 客户端。 */
export interface AcpLink {
  /** 交给 `@deepseek-ai/dsh-acp` 的 `config.stream`。 */
  readonly stream: AcpMessageStream
  /** 模拟对端的客户端。 */
  readonly client: AcpClient
}

/**
 * 造一条进程内 ACP 链路（服务端与客户端各拿一端）。
 *
 * 服务端是**消息级**的（ACP 的 `Stream` 契约）；客户端是**字节级**的（真实 stdio
 * 的形状）。两者之间就是本文件要演示的那层：切行、编解码。
 * @returns 已接好的链路；`client.close()` 会让服务端读到 EOF。
 */
export function createAcpLink(): AcpLink {
  // 客户端 → 服务端：字节进来，切行解析成消息再喂给服务端。
  const inbound = new LineDecoder()
  const queued: JsonRpcMessage[] = []
  let serverSide: ReadableStreamDefaultController<JsonRpcMessage> | undefined
  const flush = (): void => {
    if (serverSide === undefined) return
    while (queued.length > 0) serverSide.enqueue(queued.shift() as JsonRpcMessage)
  }
  const serverReadable = new ReadableStream<JsonRpcMessage>({
    start(controller) {
      serverSide = controller
      flush()
    },
  })
  // 服务端 → 客户端：消息编码成 NDJSON 字节，客户端按行读。
  let clientSide: ReadableStreamDefaultController<Uint8Array> | undefined
  const clientReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      clientSide = controller
    },
    cancel() {
      clientSide = undefined
    },
  })
  const serverWritable = new WritableStream<JsonRpcMessage>({
    write(message) {
      clientSide?.enqueue(encodeMessage(message))
    },
    close() {
      clientSide?.close()
    },
  })
  const clientWritable = new WritableStream<Uint8Array>({
    write(chunk) {
      for (const line of inbound.push(chunk)) {
        try {
          queued.push(JSON.parse(line) as JsonRpcMessage)
        } catch {
          // 非法 JSON：真实 ACP 会回 -32700 parse error；演示客户端不该发出这种帧。
        }
      }
      flush()
    },
    close() {
      const rest = inbound.flush()
      if (rest !== '') {
        try {
          queued.push(JSON.parse(rest) as JsonRpcMessage)
        } catch {
          // 同上。
        }
      }
      flush()
      serverSide?.close()
    },
  })
  return {
    stream: { readable: serverReadable, writable: serverWritable },
    client: new AcpClient(clientReadable, clientWritable),
  }
}
