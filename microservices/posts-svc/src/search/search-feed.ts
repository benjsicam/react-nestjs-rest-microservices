import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { Prisma } from '../generated/prisma/client'
import { PrismaService } from '../prisma/prisma.service'

/**
 * What a service whose records are searchable (posts, comments, users) offers search-svc: the changes to its records
 * that the search index has yet to take, each with its record as it is now, and a reindex.
 *
 * A trigger on the service's table queues the id of every record that changes in search_outbox, in the change's own
 * transaction (see the migration search_outbox): a change that commits is queued, and one that rolls back is not, so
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
  /** The table's name, in the service's schema. */
  table: string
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

  /**
   * The oldest changes not yet acknowledged, each with its record as it is now. The record is read after its change,
   * so it is never older than the change: a change that a later one overtook is indexed with the later record, which
   * the later change then indexes again.
   */
  async listChanges(pageSize = 0): Promise<SearchChange[]> {
    if (!Number.isInteger(pageSize) || pageSize < 0 || pageSize > MAX_PAGE_SIZE) throw invalidArgument('The page size must be between 1 and 1000.')

    const queued = await this.prisma.searchOutbox.findMany({ orderBy: { seq: 'asc' }, take: pageSize || DEFAULT_PAGE_SIZE })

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

    if (sequences.length > 0) await this.prisma.searchOutbox.deleteMany({ where: { seq: { in: sequences.map(toSequence) } } })
  }

  /**
   * Queues a change for every record, in one statement, so that a new index gets every record that exists, and every
   * change made since through the trigger. Returns the sequence of the last change queued, 0 when there are none.
   */
  async queueReindex(): Promise<string> {
    const outbox = Prisma.raw(this.prisma.qualified('search_outbox'))
    const table = Prisma.raw(this.prisma.qualified(this.source.table))
    const [{ last }] = await this.prisma.$queryRaw<{ last: bigint }[]>`
      WITH queued AS (INSERT INTO ${outbox} (record) SELECT id FROM ${table} ORDER BY created_at RETURNING seq)
      SELECT coalesce(max(seq), 0)::bigint AS last FROM queued`

    return last.toString()
  }
}
