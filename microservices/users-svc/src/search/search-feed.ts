import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { Client } from '../prisma/client'
import { PrismaService } from '../prisma/prisma.service'

/**
 * What a service whose records are searchable (posts, comments, users) offers search-svc: the changes to its records
 * that the search index has yet to take, each with its record as it is now, and a reindex.
 *
 * A trigger on the service's table queues the id of every record that changes in search_outbox, in the change's own
 * transaction (see prisma/migrations): a change that commits is queued, and one that rolls back is not, so
 * the index misses nothing even when search-svc, OpenSearch or the network fails. search-svc reads the queue in order,
 * indexes the records, and only then takes their changes off it, so a change is indexed at least once.
 */

/** The proto package of the search feed, and its gRPC service. */
export const SEARCH_PACKAGE = 'search'
export const SEARCH_FEED_SERVICE = 'SearchFeedService'
export const SEARCH_FEED_METHODS = {
  LIST_CHANGES: 'listChanges',
  ACK_CHANGES: 'ackChanges',
  QUEUE_REINDEX: 'queueReindex'
} as const

/** The page sizes of listChanges. */
export const DEFAULT_PAGE_SIZE = 100
export const MAX_PAGE_SIZE = 1000

export type RecordType = 'RECORD_TYPE_POST' | 'RECORD_TYPE_COMMENT' | 'RECORD_TYPE_USER'

/** A record as the search index keeps it (see search.proto): never a user's email. */
export interface SearchDocument {
  type: RecordType
  id: string
  author?: string
  post?: string
  createdAt: string
  draft: boolean
  owner?: string
  title?: string
  body?: string
  text?: string
  name?: string
}

/** A change to a record: int64 sequences travel as decimal strings, which no JavaScript number rounds. */
export interface SearchChange {
  sequence: string
  id: string
  document?: SearchDocument
}

/** A table whose records are searchable. */
export interface SearchSource<T> {
  /** The table's name. */
  table: Exclude<keyof Client['sql']['public'] & string, 'search_outbox'>
  /** Reads the records of these ids that exist, from the database: never from the cache, which may lag behind it. */
  load(ids: string[]): Promise<T[]>
  /** A record as the index keeps it. */
  document(record: T): SearchDocument
}

const invalidArgument = (message: string): RpcException => new RpcException({ code: status.INVALID_ARGUMENT, message })

/** A sequence as the caller sent it: a decimal string, a number, or a Long (int64 decoded without the longs option). */
const toSequence = (value: unknown): bigint => {
  try {
    return BigInt(String(value))
  } catch {
    throw invalidArgument('Invalid sequence.')
  }
}

export class SearchFeed<T> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly source: SearchSource<T>
  ) {}

  /** The queue of changes, in Prisma's ORM. */
  private get outbox() {
    return this.prisma.client.orm.public.SearchOutbox
  }

  /**
   * The oldest changes not yet acknowledged, each with its record as it is now. The record is read after its change,
   * so it is never older than the change: a change that a later one overtook is indexed with the later record, which
   * the later change then indexes again.
   */
  async listChanges(pageSize = 0): Promise<SearchChange[]> {
    if (!Number.isInteger(pageSize) || pageSize < 0 || pageSize > MAX_PAGE_SIZE) throw invalidArgument('The page size must be between 1 and 1000.')

    const queued = await this.outbox
      .select('seq', 'record')
      .orderBy((change) => change.seq.asc())
      .limit(pageSize || DEFAULT_PAGE_SIZE)
      .all()

    if (queued.length === 0) return []

    const records = await this.source.load([...new Set(queued.map(({ record }) => record))])
    const documents = new Map(records.map((record) => this.source.document(record)).map((document) => [document.id, document]))

    return queued.map(({ seq, record }) => ({ sequence: seq.toString(), id: record, document: documents.get(record) }))
  }

  /**
   * Takes the changes of these sequences off the queue. They are named one by one, not "up to" the last one: a
   * transaction that took an earlier sequence but committed later is still to be indexed.
   */
  async ackChanges(sequences: unknown[] = []): Promise<void> {
    if (sequences.length > MAX_PAGE_SIZE) throw invalidArgument('Too many sequences.')

    if (sequences.length > 0) await this.outbox.where((change) => change.seq.in(sequences.map(toSequence))).deleteAndCount()
  }

  /**
   * Queues a change for every record, in one statement, so that a new index gets every record that exists, and every
   * change made since through the trigger. Returns the sequence of the last change queued, 0 when there are none.
   */
  async queueReindex(): Promise<string> {
    const { sql, raw } = this.prisma.client
    const ids = sql.public[this.source.table].select('id').orderBy('created_at')
    const [{ last }] = await this.prisma.client.query(
      raw.sql`
        WITH queued AS (INSERT INTO public.search_outbox (record) ${ids} RETURNING seq)
        SELECT coalesce(max(seq), 0)::bigint AS last FROM queued`
        .returnsRow({ last: 'pg/int8@1' })
        .build()
    )

    return last.toString()
  }
}
