import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Attributes, Context, Link, SpanKind, SpanContext, trace, TraceFlags } from '@opentelemetry/api'
import { AlwaysOffSampler, AlwaysOnSampler, ParentBasedSampler, Sampler, SamplingDecision, SamplingResult, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace'
import { ATTR_DEPLOYMENT_ENVIRONMENT_NAME, ATTR_SERVICE_NAME, ATTR_SERVICE_NAMESPACE, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions'

import { SERVICE_NAME } from '../commons/service.constants'

// This module and tracing.ts run before the instrumented libraries are loaded (see instrument.ts): they must not import
// Nest, gRPC, Prisma, pg, ioredis or pino, directly or through another module of the service

export type Env = Record<string, string | undefined>

/** The service.namespace of every service of the application, which groups them in a trace viewer. */
export const SERVICE_NAMESPACE = 'react-nestjs-rest-microservices'

/** The attribute that carries the request id (x-request-id) on the spans of a call, to go from a trace to its logs and back. */
export const ATTR_REQUEST_ID = 'app.request.id'

/**
 * The OpenTelemetry settings that differ from the SDK's defaults unless the environment sets them: no log or metric
 * exporters, because the logs go to stdout, where the platform collects them with their trace and span ids, and
 * metrics are not collected yet. OTEL_LOGS_EXPORTER=otlp or OTEL_METRICS_EXPORTER=otlp turns them on.
 */
export const OTEL_DEFAULTS: Env = {
  OTEL_LOGS_EXPORTER: 'none',
  OTEL_METRICS_EXPORTER: 'none'
}

/** Sets the OTEL_DEFAULTS that the environment leaves unset, in place: the SDK reads them from process.env. */
export const applyOtelDefaults = (env: Env): Env => {
  for (const [name, value] of Object.entries(OTEL_DEFAULTS)) if (!env[name]?.trim()) env[name] = value

  return env
}

/** Whether OTEL_SDK_DISABLED turns tracing off, as the SDK reads it. */
export const isTracingDisabled = (env: Env): boolean => env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true'

/** The version in the package's package.json, or "unknown". */
export const packageVersion = (path = join(__dirname, '..', '..', 'package.json')): string => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * What the spans of the service say about it: its name and namespace, its version (SERVICE_VERSION, which the image
 * build sets to its commit, else the package's), and the environment it runs in (DEPLOYMENT_ENVIRONMENT, else
 * NODE_ENV). OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES take precedence over all of them.
 */
export const resourceAttributes = (env: Env): Attributes => ({
  [ATTR_SERVICE_NAME]: SERVICE_NAME,
  [ATTR_SERVICE_NAMESPACE]: SERVICE_NAMESPACE,
  [ATTR_SERVICE_VERSION]: env.SERVICE_VERSION?.trim() || packageVersion(),
  [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: env.DEPLOYMENT_ENVIRONMENT?.trim() || env.NODE_ENV?.trim() || 'development'
})

/** OTEL_TRACES_SAMPLER_ARG, the ratio of traces to sample, if it is a number from 0 to 1, or 1. */
export const samplerRatio = (value?: string): number => {
  const ratio = Number(value)

  return value?.trim() && ratio >= 0 && ratio <= 1 ? ratio : 1
}

/**
 * The sampler that OTEL_TRACES_SAMPLER and OTEL_TRACES_SAMPLER_ARG name, as the specification defines them, or
 * parentbased_always_on. The parent-based samplers follow the decision of the caller, so that a trace is kept or
 * dropped as a whole across the services: the ratio applies where a trace starts, at the gateway.
 */
export const configuredSampler = (env: Env): Sampler => {
  const ratio = samplerRatio(env.OTEL_TRACES_SAMPLER_ARG)

  switch (env.OTEL_TRACES_SAMPLER?.trim().toLowerCase()) {
    case 'always_on':
      return new AlwaysOnSampler()
    case 'always_off':
      return new AlwaysOffSampler()
    case 'traceidratio':
      return new TraceIdRatioBasedSampler(ratio)
    case 'parentbased_always_off':
      return new ParentBasedSampler({ root: new AlwaysOffSampler() })
    case 'parentbased_traceidratio':
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) })
    default:
      return new ParentBasedSampler({ root: new AlwaysOnSampler() })
  }
}

/**
 * The start of the names the gRPC instrumentation gives the spans of the standard health service
 * (grpc.health.v1.Health), which grpc_health_probe, the kubelet and the gateway's readiness check call every few seconds.
 */
export const HEALTH_SPAN_PREFIX = 'grpc.grpc.health.v1.Health/'

/** The name of the spans of the search feed's reads, which search-svc makes every second whatever users do. */
export const FEED_POLL_SPAN = 'grpc.search.SearchFeedService/listChanges'

const isSpanContextSampled = ({ traceFlags }: SpanContext): boolean => (traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED

/**
 * Drops the traces that the probes start, and those of search-svc's reads of the search feed, whose spans would drown
 * the traces that matter; it leaves every other decision to the sampler it wraps. A health check the gateway's
 * readiness probe makes is not traced there, so it comes without a parent and is dropped here too. Everything the
 * check does (a database query) is dropped with it, whatever sampler this one wraps: a span whose parent was started
 * in this process and not sampled is not sampled either, as a parent-based sampler would decide.
 */
export class ProbeFilterSampler implements Sampler {
  constructor(private readonly sampler: Sampler) {}

  shouldSample(context: Context, traceId: string, spanName: string, spanKind: SpanKind, attributes: Attributes, links: Link[]): SamplingResult {
    const parent = trace.getSpanContext(context)
    if (parent ? !parent.isRemote && !isSpanContextSampled(parent) : spanName.startsWith(HEALTH_SPAN_PREFIX) || spanName === FEED_POLL_SPAN) return { decision: SamplingDecision.NOT_RECORD }

    return this.sampler.shouldSample(context, traceId, spanName, spanKind, attributes, links)
  }

  toString(): string {
    return `ProbeFilter{${this.sampler.toString()}}`
  }
}
