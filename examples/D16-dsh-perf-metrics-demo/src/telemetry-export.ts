/**
 * telemetry-export.ts —— 用真 OTel SDK 导出投影出来的 span / metric，目的地是
 * **内存 exporter**（`InMemorySpanExporter` / `InMemoryMetricExporter`）：
 * 不注册全局 provider、不连 collector、不需要 key，跑完直接读内存里的成品。
 *
 * 这一层只做三件事：
 *   1. 按投影给出的父子关系 startSpan / end（时间用事件自身的 startMs / endMs，
 *      所以 span 的时间轴就是会话的时间轴，不是函数调用耗时）；
 *   2. 把投影的计数器值 add 到对应的 Counter；
 *   3. forceFlush 之后从 exporter 里把**导出的**成品读回来——断言与打印都读
 *      导出物，而不是读我们自己的中间变量。
 *
 * 为什么不让 dsh 自己产出 span：上游 `@deepseek-ai/dsh-otel` 只发 OTLP log
 * 记录（session-log 通道），DSH 里没有 tracer/meter 生产者，也没有安装全局
 * provider（上游 README 明说）。所以 span / metric 的语义由消费方定义，本示例
 * 按 OTel GenAI 约定把会话折成 `dsh.session` ⊃ `dsh.turn` ⊃ `dsh.step`。
 *
 * 出题意图：让断言与打印读的是**导出物**而不是中间变量——先走一遍真 SDK，
 *   再从内存 exporter 里把成品读回来，导出的东西才算数。
 * 知识点锚点：[K14]（编号见 README「0 知识点清单」）
 */
import { context, trace } from '@opentelemetry/api'
import type { Attributes, Span } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import type { TelemetryView } from './telemetry-projection.ts'

/** instrumentation scope：把"谁定义的这套语义"写进出口本身。 */
export const SCOPE_NAME = 'dsh-lab.perf-metrics.telemetry'
/** scope 版本（与示例的 0.2.0 同代）。 */
export const SCOPE_VERSION = '0.2.0'

/** 从内存 exporter 读回的一个 span。 */
export interface ExportedSpan {
  readonly name: string
  /** 父 span 名；根为 null。 */
  readonly parent: string | null
  readonly startMs: number
  readonly endMs: number
  readonly attributes: Record<string, string | number | boolean>
}

/** 从内存 exporter 读回的一个指标数据点。 */
export interface ExportedMetric {
  readonly name: string
  readonly description: string
  readonly unit: string
  readonly value: number
}

/** 一次导出的成品：span 列表（按导出顺序）与指标列表。 */
export interface ExportedTelemetry {
  readonly spans: readonly ExportedSpan[]
  readonly metrics: readonly ExportedMetric[]
}

/** 读回导出物用的最小结构（SDK 的 MetricData 是四型联合，这里只读 SUM 点）。 */
interface RawMetricData {
  readonly descriptor: { readonly name: string; readonly description: string; readonly unit: string }
  readonly dataPoints: readonly { readonly value: number }[]
}

/** HrTime（[秒, 纳秒]）→ 毫秒。 */
function hrToMs(hr: readonly [number, number]): number {
  return hr[0] * 1000 + hr[1] / 1e6
}

/** 把投影的 span / metric 走一遍真 SDK，再从内存 exporter 读回成品。 */
export async function exportTelemetry(view: TelemetryView): Promise<ExportedTelemetry> {
  // [K14] 断言与打印读的是导出物：先 startSpan/endSpan + createCounter.add 走一遍真 SDK，
  // 再 forceFlush，从内存 exporter 里把成品读回来——中间变量不算数。
  const spanExporter = new InMemorySpanExporter()
  const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] })
  const tracer = tracerProvider.getTracer(SCOPE_NAME, SCOPE_VERSION)

  // 父 span 逐个压栈：turn 挂根、step 挂它所属的 turn，形成三层树。
  // 导出物里只有 SpanContext，所以顺手把 spanId → 名字记下来，供父名回读。
  const started: Span[] = []
  const names = new Map<string, string>()
  for (const spec of view.spans) {
    const parentContext = spec.parent === null
      ? context.active()
      : trace.setSpan(context.active(), started[spec.parent]!)
    const span = tracer.startSpan(
      spec.name,
      { startTime: new Date(spec.startMs), attributes: spec.attributes as Attributes },
      parentContext,
    )
    span.end(new Date(spec.endMs))
    started.push(span)
    names.set(span.spanContext().spanId, spec.name)
  }
  await tracerProvider.forceFlush()

  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const meterProvider = new MeterProvider({
    readers: [new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 })],
  })
  const meter = meterProvider.getMeter(SCOPE_NAME, SCOPE_VERSION)
  for (const metric of view.metrics) {
    meter.createCounter(metric.name, { description: metric.description, unit: metric.unit }).add(metric.value)
  }
  await meterProvider.forceFlush()

  const spans: ExportedSpan[] = spanExporter.getFinishedSpans().map(span => ({
    name: span.name,
    parent: span.parentSpanContext === undefined ? null : names.get(span.parentSpanContext.spanId) ?? null,
    startMs: hrToMs(span.startTime),
    endMs: hrToMs(span.endTime),
    attributes: { ...span.attributes } as Record<string, string | number | boolean>,
  }))

  const metrics: ExportedMetric[] = []
  for (const resourceMetrics of metricExporter.getMetrics()) {
    for (const scopeMetrics of resourceMetrics.scopeMetrics) {
      for (const metric of scopeMetrics.metrics as readonly RawMetricData[]) {
        const value = metric.dataPoints[0]?.value
        if (typeof value !== 'number') continue
        metrics.push({
          name: metric.descriptor.name,
          description: metric.descriptor.description,
          unit: metric.descriptor.unit,
          value,
        })
      }
    }
  }

  await tracerProvider.shutdown()
  await meterProvider.shutdown()
  return { spans, metrics }
}
