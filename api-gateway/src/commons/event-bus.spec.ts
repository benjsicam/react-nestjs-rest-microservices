import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { EventEmitter } from 'events'
import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import Redis from 'ioredis'
import { firstValueFrom, take, toArray } from 'rxjs'

import { InMemoryEventBus, RedisEventBus, TRACE_CONTEXT_KEY } from './event-bus'

/** A stand-in for the two Redis connections: what one publishes, the other receives if it subscribed to the channel. */
const fakeRedis = () => {
  const subscriber = Object.assign(new EventEmitter(), {
    channels: new Set<string>(),
    subscribe: vi.fn(async (channel: string) => subscriber.channels.add(channel)),
    unsubscribe: vi.fn(async (channel: string) => subscriber.channels.delete(channel)),
    disconnect: vi.fn()
  })
  const publisher = {
    publish: vi.fn(async (channel: string, message: string) => {
      if (subscriber.channels.has(channel)) subscriber.emit('message', channel, message)

      return 1
    }),
    disconnect: vi.fn()
  }

  return { publisher, subscriber }
}

describe('RedisEventBus', () => {
  it('delivers the events of a topic, as JSON over its prefixed channel', async () => {
    const { publisher, subscriber } = fakeRedis()
    const bus = new RedisEventBus(publisher as unknown as Redis, subscriber as unknown as Redis, 'test:events:')
    const received = firstValueFrom(bus.events<{ id: string }>('post-added').pipe(take(2), toArray()))

    await bus.publish('comment-added', { id: 'elsewhere' })
    await bus.publish('post-added', { id: 'p1' })
    await bus.publish('post-added', { id: 'p2' })

    await expect(received).resolves.toEqual([{ id: 'p1' }, { id: 'p2' }])
    expect(publisher.publish).toHaveBeenCalledWith('test:events:post-added', JSON.stringify({ id: 'p1' }))
  })

  it('subscribes once per topic, however many streams, and unsubscribes after the last', async () => {
    const { publisher, subscriber } = fakeRedis()
    const bus = new RedisEventBus(publisher as unknown as Redis, subscriber as unknown as Redis)

    const first = bus.events('post-added').subscribe()
    const second = bus.events('post-added').subscribe()

    expect(subscriber.subscribe).toHaveBeenCalledTimes(1)

    first.unsubscribe()
    expect(subscriber.unsubscribe).not.toHaveBeenCalled()

    second.unsubscribe()
    expect(subscriber.unsubscribe).toHaveBeenCalledWith('post-added')
    expect(subscriber.listenerCount('message')).toBe(0)
  })

  it('fails the streams of a topic it cannot subscribe to', async () => {
    const { publisher, subscriber } = fakeRedis()
    const bus = new RedisEventBus(publisher as unknown as Redis, subscriber as unknown as Redis)

    subscriber.subscribe.mockRejectedValueOnce(new Error('Connection is closed.'))

    await expect(firstValueFrom(bus.events('post-added'))).rejects.toThrow('Connection is closed.')
  })

  it('disconnects both connections when it closes', async () => {
    const { publisher, subscriber } = fakeRedis()

    await new RedisEventBus(publisher as unknown as Redis, subscriber as unknown as Redis).close()

    expect(publisher.disconnect).toHaveBeenCalled()
    expect(subscriber.disconnect).toHaveBeenCalled()
  })
})

describe('RedisEventBus tracing', () => {
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
    trace.setGlobalTracerProvider(provider)
    propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }))
  })

  afterEach(() => exporter.reset())

  afterAll(() => {
    trace.disable()
    propagation.disable()
    context.disable()
  })

  const spans = async () => (await provider.forceFlush(), exporter.getFinishedSpans())

  it("carries the publisher's trace to a consumer span, around the streams' work for the event", async () => {
    const { publisher, subscriber } = fakeRedis()
    const bus = new RedisEventBus(publisher as unknown as Redis, subscriber as unknown as Redis, 'test:events:')
    const activeWhenDelivered: string[] = []
    const received = firstValueFrom(bus.events<{ id: string }>('post-added').pipe(take(1)))

    bus.events('post-added').subscribe(() => activeWhenDelivered.push((trace.getActiveSpan() as unknown as { name: string }).name))

    await trace.getTracer('test').startActiveSpan('POST /posts', async (request) => {
      await bus.publish('post-added', { id: 'p1' })
      request.end()
    })

    // Delivered without the trace context, which only travels in the message
    await expect(received).resolves.toEqual({ id: 'p1' })
    expect(JSON.parse(publisher.publish.mock.calls[0][1])).toEqual({ [TRACE_CONTEXT_KEY]: { traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/) }, id: 'p1' })

    const finished = await spans()
    const [send, request, process] = ['send post-added', 'POST /posts', 'process post-added'].map((name) => finished.find((span) => span.name === name))

    expect(send).toMatchObject({
      kind: SpanKind.PRODUCER,
      attributes: { 'messaging.system.name': 'redis', 'messaging.destination.name': 'test:events:post-added', 'messaging.operation.type': 'send' }
    })
    expect(process).toMatchObject({ kind: SpanKind.CONSUMER, attributes: { 'messaging.operation.type': 'process' } })
    expect(send?.parentSpanContext?.spanId).toBe(request?.spanContext().spanId)
    expect(process?.spanContext().traceId).toBe(request?.spanContext().traceId)
    expect(process?.parentSpanContext?.spanId).toBe(send?.spanContext().spanId)
    expect(activeWhenDelivered).toEqual(['process post-added'])
  })

  it('marks the producer span failed when the event cannot be published', async () => {
    const { publisher, subscriber } = fakeRedis()
    const bus = new RedisEventBus(publisher as unknown as Redis, subscriber as unknown as Redis)

    publisher.publish.mockRejectedValueOnce(new Error('Connection is closed.'))

    await expect(bus.publish('post-added', { id: 'p1' })).rejects.toThrow('Connection is closed.')

    const [send] = await spans()

    expect(send.status).toEqual({ code: SpanStatusCode.ERROR, message: 'Connection is closed.' })
  })

  it('delivers an event that names no trace, and one from a publisher that does not trace', async () => {
    const { publisher, subscriber } = fakeRedis()
    const bus = new RedisEventBus(publisher as unknown as Redis, subscriber as unknown as Redis)
    const received = firstValueFrom(bus.events('post-added').pipe(take(2), toArray()))

    subscriber.channels.add('post-added')
    subscriber.emit('message', 'post-added', JSON.stringify({ id: 'p1' }))
    subscriber.emit('message', 'post-added', JSON.stringify({ [TRACE_CONTEXT_KEY]: 'not a carrier', id: 'p2' }))

    await expect(received).resolves.toEqual([{ id: 'p1' }, { id: 'p2' }])
  })
})

describe('InMemoryEventBus', () => {
  it('delivers the events of a topic, and ends its streams when it closes', async () => {
    const bus = new InMemoryEventBus()
    const received = firstValueFrom(bus.events('post-added').pipe(toArray()))

    await bus.publish('post-added', 1)
    await bus.publish('other', 2)
    await bus.close()

    await expect(received).resolves.toEqual([1])
  })
})
