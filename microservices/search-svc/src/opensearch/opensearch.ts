import { STATUS_CODES } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

import { SpanKind, trace } from '@opentelemetry/api'

import { withSpan } from '../tracing/tracing'

/** Where the OpenSearch cluster is. */
export interface OpenSearchConfig {
  /** The cluster's address, such as http://opensearch:9200. */
  url: string
  username?: string
  password?: string
}

/**
 * How long one request to OpenSearch may take, so that a node that hangs fails the search rather than holding it until
 * the gateway's deadline.
 */
export const REQUEST_TIMEOUT_MS = 5_000

/**
 * How many times a request is sent again after a failure to reach the cluster or an overloaded node (429 too: a node
 * that sheds load says so), but not after a timeout (see send).
 */
const MAX_RETRIES = 2
const RETRY_STATUSES = new Set([429, 502, 503, 504])

/** An answer of OpenSearch with an error status. Only its type is kept, not its reason, which can quote a query or a document. */
export class StatusError extends Error {
  constructor(
    readonly status: number,
    readonly type: string
  ) {
    super(`opensearch: status ${status}: ${type}`)
    this.name = 'StatusError'
  }
}

/**
 * A cluster that cannot be reached, is overloaded, or has no index yet (it is being created): a failure to retry,
 * rather than a bug, which search-svc's callers see as UNAVAILABLE.
 */
export class UnavailableError extends Error {
  constructor(readonly reason: unknown) {
    super(`opensearch: unavailable: ${reason instanceof Error ? reason.message : String(reason)}`)
    this.name = 'UnavailableError'
  }
}

/** Whether an error is an answer of this status. */
export const isStatus = (error: unknown, status: number): boolean => (error instanceof StatusError && error.status === status) || (error instanceof UnavailableError && isStatus(error.reason, status))

/** An error as search-svc's callers see it: UnavailableError unless OpenSearch refused the request itself. */
export const unavailable = (error: unknown): Error => {
  if (error instanceof StatusError && error.status !== 404 && error.status !== 429 && error.status < 500) return error

  return error instanceof UnavailableError ? error : new UnavailableError(error)
}

/** One action of a bulk request: a document to index, or one to delete (no document), at a version. */
export interface BulkAction {
  id: string
  version: number
  document?: object
}

/** What the indexer reads of a bulk request's answer: the ids of the actions that failed, and how many failed of each error type. */
export interface BulkResult {
  failed: string[]
  failures: Record<string, number>
}

/** The part of a search's answer that search-svc reads. */
export interface SearchResponse {
  hits: {
    total: { value: number }
    hits: SearchHit[]
  }
}

export interface SearchHit {
  _score?: number | null
  _source: { type: string; id: string }
  sort?: unknown[]
  highlight?: Record<string, string[]>
}

interface BulkResponse {
  items: Record<string, { _id: string; status: number; result?: string; error?: { type?: string } }>[]
}

/**
 * The cluster that holds the index, over its REST API. Each request is a client span named after its operation
 * (search blog-search, bulk blog-search-write), whose attributes never hold a query or a document: they are users'
 * words.
 */
export class OpenSearch {
  private readonly baseUrl: string
  private readonly authorization?: string

  constructor({ url, username, password }: OpenSearchConfig) {
    let parsed: URL

    try {
      parsed = new URL(url)
    } catch {
      // Not the URL itself, which may hold a password
      throw new Error('opensearch: invalid OPENSEARCH_URL')
    }

    // fetch refuses a URL with credentials: they go in a header instead
    const user = username || decodeURIComponent(parsed.username)
    const secret = password || decodeURIComponent(parsed.password)

    parsed.username = ''
    parsed.password = ''
    this.baseUrl = parsed.toString().replace(/\/+$/, '')
    this.authorization = user ? `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` : undefined
  }

  /**
   * Sends a request, of operation on target (an index or alias, for the span), with a JSON body (or NDJSON lines), and
   * returns its JSON answer.
   */
  async request<T>(operation: string, target: string, method: string, path: string, body?: unknown): Promise<T | undefined> {
    const attributes = { 'db.system.name': 'opensearch', 'db.operation.name': operation, 'db.collection.name': target }

    return withSpan(
      `${operation} ${target}`,
      attributes,
      async () => {
        const response = await this.send(method, path, body)

        trace.getActiveSpan()?.setAttribute('http.response.status_code', response.status)

        if (response.status >= 300) throw new StatusError(response.status, await errorType(response))

        if (method === 'HEAD') return undefined

        const text = await response.text()

        return text ? (JSON.parse(text) as T) : undefined
      },
      SpanKind.CLIENT
    )
  }

  /** Sends a request, and again when the cluster cannot be reached or a node is overloaded. */
  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {}
    let payload: string | undefined

    if (typeof body === 'string') {
      headers['content-type'] = 'application/x-ndjson'
      payload = body
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }

    if (this.authorization) headers.authorization = this.authorization

    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(`${this.baseUrl}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })

        if (!RETRY_STATUSES.has(response.status) || attempt === MAX_RETRIES) return response

        await response.body?.cancel()
      } catch (error) {
        // A node that hangs is not asked again: each attempt would wait for the timeout once more, and hold the search
        // until the gateway's deadline, which is what the timeout is there to prevent
        if (attempt === MAX_RETRIES || isTimeout(error)) throw new Error(`opensearch: ${describe(error)}`, { cause: error })
      }

      await sleep(100 * (attempt + 1))
    }
  }

  /** Runs a search on an index or alias. */
  async search(target: string, body: object): Promise<SearchResponse> {
    try {
      return (await this.request<SearchResponse>('search', target, 'POST', `/${encodeURIComponent(target)}/_search`, body))!
    } catch (error) {
      throw unavailable(error)
    }
  }

  /**
   * Applies actions to the index of a write alias, with external versions: an action older than the document's version
   * (a change indexed twice, the later first) is refused with 409 and changes nothing, which is what it should do. It
   * returns the ids of the actions that failed otherwise, and how many failed of each error type.
   */
  async bulk(alias: string, actions: BulkAction[]): Promise<BulkResult> {
    const lines = actions.flatMap(({ id, version, document }) => {
      const meta = { _id: id, version, version_type: 'external' }

      return document ? [JSON.stringify({ index: meta }), JSON.stringify(document)] : [JSON.stringify({ delete: meta })]
    })

    let response: BulkResponse

    try {
      // require_alias: if the index is gone, writing must fail rather than create an index without its mappings
      response = (await this.request<BulkResponse>('bulk', alias, 'POST', `/${encodeURIComponent(alias)}/_bulk?require_alias=true`, `${lines.join('\n')}\n`))!
    } catch (error) {
      throw unavailable(error)
    }

    const failed: string[] = []
    const failures: Record<string, number> = {}

    for (const item of response.items) {
      for (const outcome of Object.values(item)) {
        // 409: an older version, which changes nothing; 404 not_found: a delete of a document that was never indexed
        if (outcome.status < 300 || outcome.status === 409 || (outcome.status === 404 && outcome.result === 'not_found')) continue

        const type = outcome.error?.type ?? String(outcome.status)

        failed.push(outcome._id)
        failures[type] = (failures[type] ?? 0) + 1
      }
    }

    // require_alias refuses each action when the index is gone: the index is to be created again, not the actions
    // retried one by one
    if (failures.index_not_found_exception) throw unavailable(new StatusError(404, 'index_not_found_exception'))

    return { failed, failures }
  }

  /** Whether an index exists. */
  async exists(index: string): Promise<boolean> {
    try {
      await this.request('indices.exists', index, 'HEAD', `/${encodeURIComponent(index)}`)

      return true
    } catch (error) {
      if (isStatus(error, 404)) return false

      throw error
    }
  }

  /** Creates an index, with its settings and mappings. */
  async create(index: string, definition: object): Promise<void> {
    try {
      await this.request('indices.create', index, 'PUT', `/${encodeURIComponent(index)}`, definition)
    } catch (error) {
      if (!(error instanceof StatusError && error.type === 'resource_already_exists_exception')) throw error
    }
  }

  /** Whether an index has every record: whether markFilled marked it. */
  async filled(index: string): Promise<boolean> {
    const mappings = await this.request<Record<string, { mappings?: { _meta?: { filled?: boolean } } }>>('indices.get_mapping', index, 'GET', `/${encodeURIComponent(index)}/_mapping`)

    return mappings?.[index]?.mappings?._meta?.filled === true
  }

  /**
   * Marks an index as having every record, in its mapping's metadata, so that it survives restarts of search-svc: until
   * then, each start fills it again.
   */
  async markFilled(index: string): Promise<void> {
    await this.request('indices.put_mapping', index, 'PUT', `/${encodeURIComponent(index)}/_mapping`, { _meta: { filled: true } })
  }

  /** The indices an alias points to: none when it does not exist. */
  async aliased(alias: string): Promise<string[]> {
    try {
      return Object.keys((await this.request<Record<string, unknown>>('indices.get_alias', alias, 'GET', `/_alias/${encodeURIComponent(alias)}`)) ?? {})
    } catch (error) {
      if (isStatus(error, 404)) return []

      throw error
    }
  }

  /** Applies alias actions at once: a search sees the old index or the new one, never neither. */
  async updateAliases(actions: object[]): Promise<void> {
    await this.request('indices.update_aliases', '_aliases', 'POST', '/_aliases', { actions })
  }

  /** Deletes an index, or the indices of a pattern. */
  async delete(index: string): Promise<void> {
    await this.request('indices.delete', index, 'DELETE', `/${encodeURIComponent(index)}`)
  }

  /** Makes what was indexed searchable now, rather than within the index's refresh interval: for tests. */
  async refresh(target: string): Promise<void> {
    await this.request('indices.refresh', target, 'POST', `/${encodeURIComponent(target)}/_refresh`)
  }

  /** Checks that the cluster answers, for the health service. */
  async ping(): Promise<void> {
    try {
      await this.request('ping', 'cluster', 'HEAD', '/')
    } catch (error) {
      throw unavailable(error)
    }
  }
}

/** The type of an error answer: an object with a type, or a sentence ("alias [blog-search] missing"), which is not kept. */
const errorType = async (response: Response): Promise<string> => {
  try {
    const { error } = (await response.json()) as { error?: { type?: string } | string }

    if (typeof error === 'object' && error?.type) return error.type
  } catch {
    // Not JSON, or no body (HEAD)
  }

  return STATUS_CODES[response.status] ?? String(response.status)
}

/** Whether a request was cut short by its timeout (AbortSignal.timeout). */
const isTimeout = (error: unknown): boolean => error instanceof Error && error.name === 'TimeoutError'

/** Why a request could not be sent: fetch puts the reason (ECONNREFUSED, a timeout) in the cause. */
const describe = (error: unknown): string => {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause

  if (isTimeout(error)) return `no answer within ${REQUEST_TIMEOUT_MS} ms`

  return cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error))
}
