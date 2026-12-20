import { setTimeout as sleep } from 'node:timers/promises'

import { SpanStatusCode, trace } from '@opentelemetry/api'
import { PinoLogger } from 'nestjs-pino'

import { isStatus } from '../opensearch/opensearch'
import { HIGHLIGHT_POST_TAG, HIGHLIGHT_PRE_TAG, typeName } from './query'
import { SearchIndex } from './search-index'
import { withSpan } from '../tracing/tracing'
import { RecordType, SearchChange, SearchDocument } from './search.interface'

/**
 * The pace of the indexer: a feed is read every poll interval while it is idle, at once again while it has a backlog,
 * and after a growing pause, up to MAX_BACKOFF_MS, while it or OpenSearch fails.
 */
export const DEFAULT_POLL_INTERVAL_MS = 1_000
export const BATCH_SIZE = 500
export const MAX_BACKOFF_MS = 30_000

/** The search feed of a service whose records are searchable, as promises. */
export interface FeedClient {
  listChanges(input: { pageSize: number }): Promise<{ changes?: SearchChange[] }>
  ackChanges(input: { sequences: string[] }): Promise<unknown>
  queueReindex(input: Record<string, never>): Promise<{ lastSequence?: string }>
}

export interface Feed {
  type: RecordType
  client: FeedClient
}

/** A record as the index keeps it (see index.json). */
export interface IndexedDocument {
  type: string
  id: string
  key: string
  author?: string
  post?: string
  owner?: string
  draft: boolean
  createdAt?: string
  title?: string
  body?: string
  text?: string
  name?: string
}

/** The id of a record's document: ids are unique per type only. */
export const documentId = (type: RecordType, id: string): string => `${typeName(type)}:${id}`

/** The characters that wrap a match in a highlight, taken out of what is indexed, so that a record's own text cannot fake one. */
const HIGHLIGHT_MARKS = new RegExp(`[${HIGHLIGHT_PRE_TAG}${HIGHLIGHT_POST_TAG}]`, 'g')

const clean = (text?: string): string | undefined => text?.replace(HIGHLIGHT_MARKS, ' ') || undefined

export const toDocument = (source: SearchDocument): IndexedDocument => ({
  type: typeName(source.type)!,
  id: source.id,
  key: documentId(source.type, source.id),
  author: source.author || undefined,
  post: source.post || undefined,
  owner: source.owner || undefined,
  draft: source.draft === true,
  createdAt: source.createdAt || undefined,
  title: clean(source.title),
  body: clean(source.body),
  text: clean(source.text),
  name: clean(source.name)
})

/** Waits for ms, or until signal aborts: false then. */
const pause = async (ms: number, signal: AbortSignal): Promise<boolean> => {
  try {
    await sleep(ms, undefined, { signal })

    return true
  } catch {
    return false
  }
}

/**
 * Keeps the index up to date with the services' records: it reads each service's feed in order, indexes the records
 * that changed, and acknowledges the changes it indexed, so that the feed keeps any it did not.
 */
export class Indexer {
  private readonly abort = new AbortController()
  private running?: Promise<void>
  /** Lets one feed at a time prepare the index again. */
  private preparing: Promise<void> = Promise.resolve()
  /**
   * While a new version of the index fills, the last change that the fill queued in each feed that has not passed it
   * yet.
   */
  private filling = new Map<RecordType, bigint>()

  constructor(
    private readonly index: SearchIndex,
    private readonly feeds: Feed[],
    private readonly logger: PinoLogger,
    private readonly intervalMs = DEFAULT_POLL_INTERVAL_MS
  ) {}

  /** Starts indexing, until stop. */
  start(): void {
    this.running ??= this.run(this.abort.signal)
  }

  /** Stops indexing, once the batches being indexed are done. */
  async stop(): Promise<void> {
    this.abort.abort()
    await this.running
  }

  /** Indexes until signal aborts. It prepares the index first, retrying until OpenSearch and the feeds answer. */
  async run(signal: AbortSignal): Promise<void> {
    for (let backoff = this.intervalMs; ; backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)) {
      try {
        await this.prepare()
        break
      } catch (error) {
        this.logger.warn({ err: error, retryInMs: backoff }, 'Failed to prepare the search index; retrying')

        if (!(await pause(backoff, signal))) return
      }
    }

    await Promise.all(this.feeds.map((feed) => this.follow(feed, signal)))
  }

  /**
   * Prepares the index (see SearchIndex.prepare) and, when its version is to be filled, queues every record of every
   * feed again. A fill that a restart interrupted starts over: indexing a record twice changes nothing.
   */
  private async prepare(): Promise<void> {
    const previous = this.preparing
    let release!: () => void

    this.preparing = new Promise((resolve) => (release = resolve))
    await previous

    try {
      await withSpan(`prepare ${this.index.name}`, {}, async () => {
        if (!(await this.index.prepare())) return

        const filling = new Map<RecordType, bigint>()

        for (const feed of this.feeds) {
          const { lastSequence } = await feed.client.queueReindex({})

          filling.set(feed.type, BigInt(lastSequence || 0))
        }

        this.filling = filling
        this.logger.info({ index: this.index.name }, 'Filling the search index with every record')
      })
    } finally {
      release()
    }
  }

  /** Indexes a feed's changes until signal aborts. */
  private async follow(feed: Feed, signal: AbortSignal): Promise<void> {
    let backoff = this.intervalMs

    while (!signal.aborted) {
      let count: number

      try {
        count = await this.step(feed)
      } catch (error) {
        if (signal.aborted) return

        this.logger.warn({ feed: typeName(feed.type), err: error, retryInMs: backoff }, 'Failed to index changes; retrying')

        // The index is gone (deleted by hand, a cluster restored empty): it is created and filled again
        if (isStatus(error, 404)) await this.prepare().catch((err: unknown) => this.logger.warn({ err }, 'Failed to prepare the search index'))

        await pause(backoff, signal)
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
        continue
      }

      // A backlog: the next batch at once
      if (count < BATCH_SIZE) await pause(this.intervalMs, signal)

      backoff = this.intervalMs
    }
  }

  /** Indexes a batch of a feed's changes, and returns how many it read. */
  async step(feed: Feed): Promise<number> {
    const { changes = [] } = await feed.client.listChanges({ pageSize: BATCH_SIZE })

    if (changes.length === 0) {
      await this.passed(feed.type, 0n)

      return 0
    }

    const name = typeName(feed.type)

    return withSpan(`index ${name}`, { 'app.search.changes': changes.length }, async () => {
      // One action per record, at its latest change: the record is the same in each of its changes, as it is now
      const latest = new Map<string, SearchChange>()

      for (const change of changes) {
        const previous = latest.get(change.id)

        if (!previous || BigInt(change.sequence) > BigInt(previous.sequence)) latest.set(change.id, change)
      }

      const actions = [...latest.values()].map(({ id, sequence, document }) => ({
        id: documentId(feed.type, id),
        version: Number(sequence),
        document: document ? toDocument(document) : undefined
      }))

      const { failed, failures } = await this.index.openSearch.bulk(this.index.writeAlias, actions)

      if (failed.length > 0) {
        // They stay in the feed, and are retried with the next batches
        trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR, message: 'some records were not indexed' })
        this.logger.error({ feed: name, count: failed.length, errors: failures, ids: failed }, 'Some records were not indexed')
      }

      const failedIds = new Set(failed)
      const acked = changes.filter(({ id }) => !failedIds.has(documentId(feed.type, id))).map(({ sequence }) => sequence)

      // Should the acknowledgment fail, the changes are indexed again with the next batch, which changes nothing
      await feed.client.ackChanges({ sequences: acked })

      if (acked.length === changes.length) await this.passed(feed.type, BigInt(changes[0].sequence))

      return changes.length
    })
  }

  /**
   * Records that a feed's oldest pending change is now lowest (0 for none), and promotes the index once every feed is
   * past the changes its fill queued.
   */
  private async passed(type: RecordType, lowest: bigint): Promise<void> {
    const last = this.filling.get(type)

    if (last === undefined || (lowest !== 0n && lowest <= last)) return

    this.filling.delete(type)

    if (this.filling.size > 0) return

    try {
      await this.index.promote()
    } catch (error) {
      // Tried again when a feed is next read
      this.filling.set(type, last)
      this.logger.warn({ err: error }, 'Failed to swap to the new search index')
    }
  }
}
