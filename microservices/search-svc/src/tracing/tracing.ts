import { Attributes, Span, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { GrpcInstrumentation } from '@opentelemetry/instrumentation-grpc'
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino'
import { containerDetector } from '@opentelemetry/resource-detector-container'
import { defaultResource, envDetector, hostDetector, osDetector, processDetector, resourceFromAttributes, serviceInstanceIdDetector } from '@opentelemetry/resources'
import { NodeSDK } from '@opentelemetry/sdk-node'

import { SERVICE_NAME } from '../commons/service.constants'
import { applyOtelDefaults, ATTR_REQUEST_ID, configuredSampler, Env, isTracingDisabled, ProbeFilterSampler, resourceAttributes } from './tracing.options'

/** How long shutdown waits for the spans still buffered to be exported, so that it never holds up the exit for long. */
export const SHUTDOWN_TIMEOUT_MS = 5_000

let sdk: NodeSDK | undefined
let flushing: Promise<void> | undefined

/**
 * What is traced: the gRPC calls the service serves, in the trace of the caller that the call's metadata names (W3C
 * traceparent), and those it makes to the search feeds (but not their reads, see ProbeFilterSampler); the requests to
 * OpenSearch (see OpenSearch, which makes their spans: fetch is not instrumented) and the batches indexed (see
 * Indexer). Its log lines get the trace_id and span_id of the span they are written in.
 */
export const instrumentations = () => [new GrpcInstrumentation(), new PinoInstrumentation({ disableLogSending: true })]

/** The tracer of the service's own spans. */
export const tracer = () => trace.getTracer(SERVICE_NAME)

/**
 * Starts the OpenTelemetry SDK, unless OTEL_SDK_DISABLED is true: spans go in batches to the OTLP endpoint of the
 * environment (OTEL_EXPORTER_OTLP_ENDPOINT, http/protobuf on :4318 by default; OTEL_EXPORTER_OTLP_PROTOCOL=grpc for
 * :4317), sampled as OTEL_TRACES_SAMPLER says (but never the probes' health checks), and propagated as W3C trace
 * context and baggage (OTEL_PROPAGATORS).
 */
export const startTracing = (env: Env = process.env): NodeSDK | undefined => {
  if (sdk || isTracingDisabled(env)) return sdk

  applyOtelDefaults(env)

  sdk = new NodeSDK({
    resource: defaultResource().merge(resourceFromAttributes(resourceAttributes(env))),
    // In order of precedence, lowest first: OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES (envDetector) win
    resourceDetectors: [serviceInstanceIdDetector, processDetector, hostDetector, osDetector, containerDetector, envDetector],
    sampler: new ProbeFilterSampler(configuredSampler(env)),
    instrumentations: instrumentations()
  })
  sdk.start()

  return sdk
}

/**
 * Exports the spans still buffered and stops tracing, giving up after timeoutMs. Called as the application shuts down
 * (see AppModule), and before the process exits on a fatal error.
 */
export const shutdownTracing = (timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<void> => {
  const current = sdk

  sdk = undefined

  // A later call, such as a fatal error during a graceful shutdown, waits for the export the first one started
  if (current) flushing = flush(current, timeoutMs)

  return flushing ?? Promise.resolve()
}

/**
 * Writes a warning in the shape of the service's log lines: tracing runs before pino may be loaded, and must not load
 * it (see instrument.ts).
 */
export const warn = (msg: string, error?: unknown): void => {
  const err = error instanceof Error ? { type: error.name, message: error.message } : error
  process.stdout.write(`${JSON.stringify({ level: 'warn', time: new Date().toISOString(), service: SERVICE_NAME, msg, ...(err !== undefined && { err }) })}\n`)
}

/** Shuts the SDK down, which exports what it still holds, and reports spans that could not be exported. */
const flush = async (current: NodeSDK, timeoutMs: number): Promise<void> => {
  let timer: NodeJS.Timeout | undefined

  await Promise.race([
    current.shutdown().catch((error: unknown) => warn('Could not export the last spans', error)),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => (warn(`Gave up exporting the last spans after ${timeoutMs} ms`), resolve()), timeoutMs).unref()
    })
  ])
  clearTimeout(timer)
}

/** The span of the call being handled, if it is traced. */
const activeSpan = (): Span | undefined => trace.getActiveSpan()

/** Puts the request id on the call's span, so that a trace leads to the call's log lines and the other way round. */
export const setRequestId = (requestId: string): void => {
  activeSpan()?.setAttribute(ATTR_REQUEST_ID, requestId)
}

/** Marks the span being handled as failed, with the error that failed it, for an error that is not the caller's mistake. */
export const recordError = (error: unknown): void => {
  const span = activeSpan()

  if (!span) return

  span.recordException(error instanceof Error ? error : String(error))
  span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : undefined })
}

/**
 * Runs work in a span of its own, a child of the span being handled, which ends when the work does and is marked as
 * failed if it throws. For work no instrumentation traces.
 */
export const withSpan = <T>(name: string, attributes: Attributes, work: () => Promise<T>, kind = SpanKind.INTERNAL): Promise<T> =>
  tracer().startActiveSpan(name, { kind, attributes }, async (span) => {
    try {
      return await work()
    } catch (error) {
      recordError(error)
      throw error
    } finally {
      span.end()
    }
  })
