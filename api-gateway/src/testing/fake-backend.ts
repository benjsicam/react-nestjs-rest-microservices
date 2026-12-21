import { randomUUID } from 'crypto'
import { Observable, of, throwError } from 'rxjs'
import { omit } from 'lodash'
import { ERROR_MESSAGES } from '../http/errors'
import { USER_METADATA_KEY } from '../grpc/client-options'

/**
 * In-memory stand-ins for the gRPC microservices, used by the gateway's end-to-end tests.
 * They understand just enough of Prisma's where input (equality, `equals`, `in`, `contains`, `gt`, `AND` and `OR`) and
 * orderBy input (one field) to exercise the controllers.
 */

type Row = Record<string, any>

/** An error as @grpc/grpc-js gives it to the gateway: the status code, and the service's message in `details` */
const grpcError = (code: number, details: string): Error => Object.assign(new Error(`${code} ${details}`), { code, details })

/**
 * Orders two values, alike for sorting and for `gt`: numbers by value, anything else as text, and a missing value after
 * any other, as PostgreSQL's NULLS LAST (first in a descending order).
 */
const compare = (a: unknown, b: unknown): number => {
  if (a === b) return 0

  if (a === undefined || a === null) return 1

  if (b === undefined || b === null) return -1

  return typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))
}

const fieldMatches = (value: unknown, filter: unknown): boolean => {
  // proto3 leaves out a false bool, which the services then read as false
  if (filter === false) return value === false || value === undefined

  if (filter === null || typeof filter !== 'object') return value === filter

  const { equals, in: within, contains, gt, mode } = filter as Row
  const normalize = (text: unknown): string => (mode === 'insensitive' ? String(text ?? '').toLowerCase() : String(text ?? ''))

  if (within !== undefined) return within.includes(value)

  if (contains !== undefined) return normalize(value).includes(normalize(contains))

  if (gt !== undefined) return value !== undefined && value !== null && compare(value, gt) > 0

  return value === equals
}

const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([key, condition]) => {
    if (key === 'AND') return condition.every((clause: Row) => matches(row, clause))

    if (key === 'OR') return condition.some((clause: Row) => matches(row, clause))

    return fieldMatches(row[key], condition)
  })

const parse = (where?: string): Row => (where ? JSON.parse(where) : {})

/** The rows in the order of the first field of an orderBy input, or as they are. */
const sorted = (rows: Row[], orderBy?: string): Row[] => {
  const parsed = orderBy ? (JSON.parse(orderBy) as Row | Row[]) : undefined
  const [first] = Array.isArray(parsed) ? parsed : [parsed]

  if (!first) return rows

  const [[field, direction]] = Object.entries(first)
  const sign = direction === 'desc' ? -1 : 1

  return [...rows].sort((a, b) => sign * compare(a[field], b[field]))
}

export class FakeService {
  readonly rows: Row[] = []

  /** @param omitFromFindUnique fields that findUnique leaves out, as the users service does with the password hash */
  constructor(private readonly omitFromFindUnique: string[] = []) {}

  readonly calls: { method: string; args: any[] }[] = []

  private record(method: string, args: any[]): void {
    this.calls.push({ method, args })
  }

  private page(query: Row): Row {
    const rows = sorted(
      this.rows.filter((row) => matches(row, parse(query.where))),
      query.orderBy
    )
    const edges = rows.slice(0, query.take || rows.length).map((node) => ({ node, cursor: node.id }))

    return {
      edges,
      pageInfo: {
        startCursor: edges[0]?.cursor ?? '',
        endCursor: edges[edges.length - 1]?.cursor ?? '',
        hasNextPage: edges.length < rows.length,
        hasPreviousPage: false
      }
    }
  }

  findMany(query: Row = {}): Observable<Row> {
    this.record('findMany', [query])

    return of(this.page(query))
  }

  findUnique({ id }: { id: string }): Observable<Row> {
    this.record('findUnique', [{ id }])

    const row = this.rows.find((candidate) => candidate.id === id)

    return row ? of(omit(row, this.omitFromFindUnique)) : throwError(() => grpcError(5, ERROR_MESSAGES.RECORD_NOT_FOUND))
  }

  findFirst(query: Row = {}): Observable<Row> {
    this.record('findFirst', [query])

    const row = this.rows.find((candidate) => matches(candidate, parse(query.where)))

    return row ? of(row) : throwError(() => grpcError(5, ERROR_MESSAGES.RECORD_NOT_FOUND))
  }

  count(query: Row = {}): Observable<{ count: number }> {
    this.record('count', [query])

    return of({ count: this.rows.filter((row) => matches(row, parse(query.where))).length })
  }

  create(data: Row): Observable<Row> {
    this.record('create', [data])

    const now = new Date().toISOString()
    const row = { id: randomUUID(), ...data, createdAt: now, updatedAt: now, version: 0 }

    this.rows.push(row)

    return of(row)
  }

  update({ id, data }: { id: string; data: Row }, metadata?: any): Observable<Row> {
    this.record('update', [{ id, data }, metadata])

    const row = this.rows.find((candidate) => candidate.id === id)

    if (!row) return throwError(() => grpcError(5, ERROR_MESSAGES.RECORD_NOT_FOUND))

    if (metadata && row.author !== undefined && row.author !== metadata.get(USER_METADATA_KEY)[0]) {
      return throwError(() => grpcError(7, 'You are not allowed to modify this record.'))
    }

    Object.assign(row, data, { version: row.version + 1, updatedAt: new Date().toISOString() })

    return of(row)
  }

  deleteMany(query: Row = {}): Observable<{ count: number }> {
    this.record('deleteMany', [query])

    const where = parse(query.where)
    const doomed = this.rows.filter((row) => matches(row, where))

    doomed.forEach((row) => this.rows.splice(this.rows.indexOf(row), 1))

    return of({ count: doomed.length })
  }

  /** As comments-svc's setPostVisibility: records, on every comment of the post, whether it is a draft and who wrote it. */
  setPostVisibility(visibility: { post: string; draft: boolean; author: string }): Observable<{ count: number }> {
    this.record('setPostVisibility', [visibility])

    // As the comments service, which refuses a post or author left empty
    if (!visibility.post || !visibility.author) return throwError(() => grpcError(3, 'Invalid data.'))

    const comments = this.rows.filter((row) => row.post === visibility.post)

    comments.forEach((row) => Object.assign(row, { postDraft: visibility.draft, postAuthor: visibility.author }))

    return of({ count: comments.length })
  }
}

export const fakeClient = (service: unknown) => ({ getService: () => service })
