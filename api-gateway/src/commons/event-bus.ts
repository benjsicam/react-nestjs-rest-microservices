import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Link } from '@opentelemetry/api'
import Redis from 'ioredis'
import { Observable, Subject, filter, map, share } from 'rxjs'

import { SERVICE_NAME } from './service.constants'

/**
 * The member of an event's JSON object that carries the trace context of its publisher (W3C traceparent, tracestate
 * and baggage), named as in the other implementations of the blog. It is taken off the event before delivery.
 */
export const TRACE_CONTEXT_KEY = '_traceContext'

const messagingAttributes = (channel: string, operation: 'send' | 'process'): Attributes => ({
  'messaging.system.name': 'redis',
  'messaging.destination.name': channel,
  'messaging.operation.type': operation
})

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Carries live events (a post or comment added) to the streams of every gateway replica. */
export interface EventBus {
  /** Sends an event to every subscriber of the topic, on every replica. */
  publish(topic: string, payload: unknown): Promise<void>

  /** The events of a topic, from now on. */
  events<T>(topic: string): Observable<T>

  close(): Promise<void>
}

/** An event bus within one process, for tests and a single replica. */
export class InMemoryEventBus implements EventBus {
  private readonly subject = new Subject<{ topic: string; payload: unknown }>()

  async publish(topic: string, payload: unknown): Promise<void> {
    this.subject.next({ topic, payload })
  }

  events<T>(topic: string): Observable<T> {
    return this.subject.pipe(
      filter((event) => event.topic === topic),
      map((event) => event.payload as T)
    )
  }

  async close(): Promise<void> {
    this.subject.complete()
  }
}

/**
 * An event bus over Redis pub/sub, shared by every gateway replica. A replica subscribes to a topic's channel while
 * it has a stream open on it, once however many streams there are.
 *
 * Events carry the trace context of the request that published them, so that each event a replica receives is a span
 * (a consumer span) of that request's trace, around its delivery to the replica's streams: the trace shows which
 * replicas got the event, and the calls the streams made for it.
 */
export class RedisEventBus implements EventBus {
  private readonly topics = new Map<string, Observable<unknown>>()

  constructor(
    private readonly publisher: Redis,
    private readonly subscriber: Redis,
    private readonly prefix = ''
  ) {}

  /** Publishes an event, in a producer span, with the trace context of that span when the event is an object. */
  async publish(topic: string, payload: unknown): Promise<void> {
    const channel = this.channel(topic)

    await trace.getTracer(SERVICE_NAME).startActiveSpan(`send ${topic}`, { kind: SpanKind.PRODUCER, attributes: messagingAttributes(channel, 'send') }, async (span) => {
      try {
        const traceContext: Record<string, string> = {}

        propagation.inject(context.active(), traceContext)

        const event = isObject(payload) && Object.keys(traceContext).length > 0 ? { [TRACE_CONTEXT_KEY]: traceContext, ...payload } : payload

        await this.publisher.publish(channel, JSON.stringify(event))
      } catch (error) {
        span.recordException(error as Error)
        span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message })
        throw error
      } finally {
        span.end()
      }
    })
  }

  events<T>(topic: string): Observable<T> {
    if (!this.topics.has(topic)) {
      const channel = this.channel(topic)
      const events = new Observable<unknown>((subscriber) => {
        const listener = (from: string, message: string) => {
          if (from === channel) this.deliver(topic, channel, message, (event) => subscriber.next(event))
        }

        this.subscriber.on('message', listener)
        this.subscriber.subscribe(channel).catch((error: unknown) => subscriber.error(error))

        return () => {
          this.subscriber.off('message', listener)
          void this.subscriber.unsubscribe(channel).catch(() => undefined)
        }
      }).pipe(share())

      this.topics.set(topic, events)
    }

    return this.topics.get(topic) as Observable<T>
  }

  async close(): Promise<void> {
    this.publisher.disconnect()
    this.subscriber.disconnect()
  }

  /**
   * Hands an event to the streams, in a consumer span of the publisher's trace (or of none, when the event names no
   * trace), linked to the span that was active when it arrived, if any. The streams' work for the event that starts
   * at once, such as the calls that expand it, happens in that span.
   */
  private deliver(topic: string, channel: string, message: string, next: (event: unknown) => void): void {
    const event: unknown = JSON.parse(message)
    let publisher = ROOT_CONTEXT

    if (isObject(event) && TRACE_CONTEXT_KEY in event) {
      if (isObject(event[TRACE_CONTEXT_KEY])) publisher = propagation.extract(ROOT_CONTEXT, event[TRACE_CONTEXT_KEY])

      delete event[TRACE_CONTEXT_KEY]
    }

    const arrival = trace.getSpanContext(context.active())
    const links: Link[] = arrival && trace.isSpanContextValid(arrival) ? [{ context: arrival }] : []
    const span = trace.getTracer(SERVICE_NAME).startSpan(`process ${topic}`, { kind: SpanKind.CONSUMER, attributes: messagingAttributes(channel, 'process'), links }, publisher)

    try {
      context.with(trace.setSpan(publisher, span), () => next(event))
    } finally {
      span.end()
    }
  }

  private channel(topic: string): string {
    return `${this.prefix}${topic}`
  }
}
