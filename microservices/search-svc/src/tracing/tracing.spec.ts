import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'

import { instrumentations, recordError, setRequestId, shutdownTracing, startTracing, warn, withSpan } from './tracing'
import { ATTR_REQUEST_ID } from './tracing.options'
import { SERVICE_NAME } from '../commons/service.constants'

describe('tracing', () => {
  describe('startTracing and shutdownTracing', () => {
    afterEach(async () => {
      vi.restoreAllMocks()
      await shutdownTracing()
    })

    it('does nothing when OTEL_SDK_DISABLED is true', () => {
      const env = { OTEL_SDK_DISABLED: 'true' }

      expect(startTracing(env)).toBeUndefined()
      expect(env).not.toHaveProperty('OTEL_LOGS_EXPORTER')
    })

    it('starts the SDK once, with its defaults applied to the environment', () => {
      const start = vi.spyOn(NodeSDK.prototype, 'start').mockReturnValue(undefined)
      const env: Record<string, string> = { OTEL_TRACES_EXPORTER: 'none' }

      const sdk = startTracing(env)

      expect(sdk).toBeInstanceOf(NodeSDK)
      expect(startTracing(env)).toBe(sdk)
      expect(start).toHaveBeenCalledTimes(1)
      expect(env.OTEL_METRICS_EXPORTER).toBe('none')
    })

    it('shuts the SDK down once', async () => {
      vi.spyOn(NodeSDK.prototype, 'start').mockReturnValue(undefined)
      const shutdown = vi.spyOn(NodeSDK.prototype, 'shutdown').mockResolvedValue(undefined)

      startTracing({})
      await shutdownTracing()
      await shutdownTracing()

      expect(shutdown).toHaveBeenCalledTimes(1)
    })

    it('gives up on a shutdown that takes too long, or fails, and says so', async () => {
      const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)

      vi.spyOn(NodeSDK.prototype, 'start').mockReturnValue(undefined)
      vi.spyOn(NodeSDK.prototype, 'shutdown').mockReturnValueOnce(new Promise(() => undefined))

      startTracing({})
      await expect(shutdownTracing(10)).resolves.toBeUndefined()

      vi.spyOn(NodeSDK.prototype, 'shutdown').mockRejectedValueOnce(new Error('unreachable'))

      startTracing({})
      await expect(shutdownTracing()).resolves.toBeUndefined()

      const lines = write.mock.calls.map(([line]) => JSON.parse(String(line)))

      expect(lines[0]).toMatchObject({ level: 'warn', service: SERVICE_NAME, msg: 'Gave up exporting the last spans after 10 ms' })
      expect(lines[1]).toMatchObject({ level: 'warn', msg: 'Could not export the last spans', err: { type: 'Error', message: 'unreachable' } })
    })

    it('makes a second call wait for the export the first one started', async () => {
      let finish: () => void = () => undefined

      vi.spyOn(NodeSDK.prototype, 'start').mockReturnValue(undefined)
      vi.spyOn(NodeSDK.prototype, 'shutdown').mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))

      startTracing({})

      const first = shutdownTracing()
      let secondDone = false
      const second = shutdownTracing().then(() => (secondDone = true))

      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(secondDone).toBe(false)

      finish()
      await Promise.all([first, second])
      expect(secondDone).toBe(true)
    })

    it('writes a warning without an error', () => {
      const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)

      warn('hello')

      expect(JSON.parse(String(write.mock.calls[0][0]))).not.toHaveProperty('err')
    })
  })

  it('instruments gRPC and pino', () => {
    const [grpc, pino] = instrumentations()

    expect(grpc.instrumentationName).toContain('grpc')
    expect(pino.getConfig()).toMatchObject({ disableLogSending: true })
  })

  describe('span helpers', () => {
    const exporter = new InMemorySpanExporter()
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
    const contextManager = new AsyncLocalStorageContextManager()
    const tracer = provider.getTracer('test')

    beforeAll(() => {
      context.setGlobalContextManager(contextManager.enable())
    })

    afterEach(() => exporter.reset())

    afterAll(() => {
      context.disable()
    })

    // Spans are exported asynchronously, even one at a time
    const inSpan = async (run: () => void) => {
      tracer.startActiveSpan('request', (span) => (run(), span.end()))
      await provider.forceFlush()
    }

    it('puts the request id on the active span', async () => {
      await inSpan(() => setRequestId('req-1'))

      expect(exporter.getFinishedSpans()[0].attributes).toEqual({ [ATTR_REQUEST_ID]: 'req-1' })
    })

    it('marks the active span as failed, with the error', async () => {
      await inSpan(() => recordError(new Error('boom')))
      await inSpan(() => recordError('not an error'))

      const [error, other] = exporter.getFinishedSpans()

      expect(error.status).toEqual({ code: SpanStatusCode.ERROR, message: 'boom' })
      expect(error.events[0].attributes).toMatchObject({ 'exception.message': 'boom' })
      expect(other.status.code).toBe(SpanStatusCode.ERROR)
    })

    it('runs work in a child span of its own, which records its failure', async () => {
      // withSpan uses the global tracer provider, which startTracing registers
      vi.spyOn(trace, 'getTracer').mockReturnValue(tracer)

      await expect(withSpan('search blog-search', { 'db.system.name': 'opensearch' }, async () => 'found', SpanKind.CLIENT)).resolves.toBe('found')
      await expect(withSpan('search blog-search', {}, async () => Promise.reject(new Error('refused')))).rejects.toThrow('refused')
      await provider.forceFlush()

      const [sent, refused] = exporter.getFinishedSpans()

      expect(sent).toMatchObject({ name: 'search blog-search', kind: SpanKind.CLIENT, attributes: { 'db.system.name': 'opensearch' } })
      expect(refused).toMatchObject({ kind: SpanKind.INTERNAL, status: { code: SpanStatusCode.ERROR, message: 'refused' } })
      vi.restoreAllMocks()
    })

    it('does nothing outside a span', () => {
      expect(() => (setRequestId('req-1'), recordError(new Error('boom')))).not.toThrow()
    })
  })
})
