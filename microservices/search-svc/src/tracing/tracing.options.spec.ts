import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api'
import { AlwaysOffSampler, AlwaysOnSampler, TracerProvider, ParentBasedSampler, SamplingDecision, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace'

import { applyOtelDefaults, configuredSampler, FEED_POLL_SPAN, HEALTH_SPAN_PREFIX, isTracingDisabled, packageVersion, ProbeFilterSampler, resourceAttributes, samplerRatio, SERVICE_NAMESPACE } from './tracing.options'
import { SERVICE_NAME } from '../commons/service.constants'
import { HEALTH_PACKAGE, HEALTH_SERVICE } from '../health/health.controller'
import { SEARCH_FEED_METHODS, SEARCH_FEED_SERVICE, SEARCH_PACKAGE } from '../search/search.constants'

describe('tracing options', () => {
  describe('applyOtelDefaults', () => {
    it('turns the log and metric exporters off unless the environment sets them', () => {
      expect(applyOtelDefaults({})).toEqual({ OTEL_LOGS_EXPORTER: 'none', OTEL_METRICS_EXPORTER: 'none' })
      expect(applyOtelDefaults({ OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: ' ' })).toEqual({ OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none' })
    })

    it('sets them in place, where the SDK reads them', () => {
      const env = {}

      applyOtelDefaults(env)

      expect(env).toHaveProperty('OTEL_LOGS_EXPORTER', 'none')
    })
  })

  it.each([
    [undefined, false],
    ['false', false],
    ['true', true],
    [' TRUE ', true]
  ])('reads OTEL_SDK_DISABLED=%p as %s', (OTEL_SDK_DISABLED, disabled) => {
    expect(isTracingDisabled({ OTEL_SDK_DISABLED })).toBe(disabled)
  })

  describe('resourceAttributes', () => {
    it('names the service, its namespace, version and environment', () => {
      expect(resourceAttributes({ SERVICE_VERSION: ' abc123 ', DEPLOYMENT_ENVIRONMENT: 'staging', NODE_ENV: 'production' })).toEqual({
        'service.name': SERVICE_NAME,
        'service.namespace': SERVICE_NAMESPACE,
        'service.version': 'abc123',
        'deployment.environment.name': 'staging'
      })
    })

    it("falls back to the package's version and NODE_ENV, then development", () => {
      expect(resourceAttributes({ NODE_ENV: 'test' })).toMatchObject({ 'service.version': packageVersion(), 'deployment.environment.name': 'test' })
      expect(resourceAttributes({})).toMatchObject({ 'deployment.environment.name': 'development' })
    })
  })

  describe('packageVersion', () => {
    it("reads the package's version", () => {
      expect(packageVersion()).toMatch(/^\d+\.\d+\.\d+/)
    })

    it('is unknown without a version or a package.json', () => {
      const dir = mkdtempSync(join(tmpdir(), 'tracing-'))

      writeFileSync(join(dir, 'package.json'), '{}')

      expect(packageVersion(join(dir, 'package.json'))).toBe('unknown')
      expect(packageVersion(join(dir, 'missing.json'))).toBe('unknown')
    })
  })

  it.each([
    [undefined, 1],
    ['', 1],
    ['0', 0],
    ['0.25', 0.25],
    ['1', 1],
    ['1.5', 1],
    ['-1', 1],
    ['half', 1]
  ])('reads OTEL_TRACES_SAMPLER_ARG=%p as a ratio of %s', (value, ratio) => {
    expect(samplerRatio(value)).toBe(ratio)
  })

  describe('configuredSampler', () => {
    it.each([
      [undefined, 'ParentBased{root=AlwaysOnSampler'],
      ['unknown', 'ParentBased{root=AlwaysOnSampler'],
      ['parentbased_always_on', 'ParentBased{root=AlwaysOnSampler'],
      ['parentbased_always_off', 'ParentBased{root=AlwaysOffSampler'],
      [' ParentBased_TraceIdRatio ', 'ParentBased{root=TraceIdRatioBased{0.1}'],
      ['traceidratio', 'TraceIdRatioBased{0.1}'],
      ['always_on', 'AlwaysOnSampler'],
      ['always_off', 'AlwaysOffSampler']
    ])('builds the sampler that OTEL_TRACES_SAMPLER=%p names', (OTEL_TRACES_SAMPLER, description) => {
      expect(configuredSampler({ OTEL_TRACES_SAMPLER, OTEL_TRACES_SAMPLER_ARG: '0.1' }).toString()).toContain(description)
    })

    it('builds the SDK samplers', () => {
      expect(configuredSampler({ OTEL_TRACES_SAMPLER: 'always_on' })).toBeInstanceOf(AlwaysOnSampler)
      expect(configuredSampler({ OTEL_TRACES_SAMPLER: 'always_off' })).toBeInstanceOf(AlwaysOffSampler)
      expect(configuredSampler({ OTEL_TRACES_SAMPLER: 'traceidratio' })).toBeInstanceOf(TraceIdRatioBasedSampler)
      expect(configuredSampler({})).toBeInstanceOf(ParentBasedSampler)
    })
  })

  describe('ProbeFilterSampler', () => {
    const sampler = new ProbeFilterSampler(new AlwaysOnSampler())
    const traceId = '0af7651916cd43dd8448eb211c80319c'
    const parent = trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId: 'b7ad6b7169203331', traceFlags: 1 })
    const decision = (context = ROOT_CONTEXT, name = `${HEALTH_SPAN_PREFIX}Check`) => sampler.shouldSample(context, traceId, name, SpanKind.SERVER, {}, []).decision

    it('names the spans of the standard health service', () => {
      expect(HEALTH_SPAN_PREFIX).toBe(`grpc.${HEALTH_PACKAGE}.${HEALTH_SERVICE}/`)
    })

    it("drops the health checks that start a trace (the probes')", () => {
      expect(decision()).toBe(SamplingDecision.NOT_RECORD)
    })

    it("drops search-svc's reads of the search feed, but not its acknowledgments", () => {
      expect(FEED_POLL_SPAN).toBe(`grpc.${SEARCH_PACKAGE}.${SEARCH_FEED_SERVICE}/${SEARCH_FEED_METHODS.LIST_CHANGES}`)
      expect(decision(ROOT_CONTEXT, FEED_POLL_SPAN)).toBe(SamplingDecision.NOT_RECORD)
      expect(decision(ROOT_CONTEXT, `grpc.${SEARCH_PACKAGE}.${SEARCH_FEED_SERVICE}/${SEARCH_FEED_METHODS.ACK_CHANGES}`)).toBe(SamplingDecision.RECORD_AND_SAMPLED)
    })

    it('drops what a dropped health check does, though the wrapped sampler would record it', () => {
      const span = new TracerProvider({ sampler }).getTracer('test').startSpan(`${HEALTH_SPAN_PREFIX}Check`)
      expect(span.isRecording()).toBe(false)
      expect(decision(trace.setSpan(ROOT_CONTEXT, span), 'prisma:client:operation')).toBe(SamplingDecision.NOT_RECORD)
    })

    it('honours an unsampled parent from another service, as the sampler it wraps decides', () => {
      const remote = trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId: 'b7ad6b7169203331', traceFlags: 0, isRemote: true })
      expect(decision(remote, 'grpc.post.PostService/FindAll')).toBe(SamplingDecision.RECORD_AND_SAMPLED)
    })

    it('leaves every other decision to the sampler it wraps', () => {
      expect(decision(parent)).toBe(SamplingDecision.RECORD_AND_SAMPLED)
      expect(decision(ROOT_CONTEXT, 'grpc.post.PostService/FindAll')).toBe(SamplingDecision.RECORD_AND_SAMPLED)
      expect(sampler.toString()).toBe('ProbeFilter{AlwaysOnSampler}')
    })
  })
})
