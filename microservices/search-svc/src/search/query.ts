import { ERROR_MESSAGES } from '../commons/error-messages'
import { invalidArgument } from '../commons/rpc-errors'
import { SearchHit as OpenSearchHit, SearchResponse } from '../opensearch/opensearch'
import { HighlightPart, RecordType, SearchInput, SearchPayload } from './search.interface'

/** The limits of a search, the same in every implementation of the blog. */
export const MAX_QUERY_LENGTH = 200
export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 50
/** The most words that are matched with typos forgiven: each is a query of its own. */
const MAX_FUZZY_TERMS = 10
/** The length, in characters, of the text of a body or comment around its matches. */
const SNIPPET_LENGTH = 160

/**
 * The highlighter wraps each match in these: control characters, which the indexer takes out of every text (see
 * toDocument), so that the parts of a highlight are told apart without HTML, which a client would have to escape.
 */
export const HIGHLIGHT_PRE_TAG = '\u0001'
export const HIGHLIGHT_POST_TAG = '\u0002'

/** The fields a query searches, a title or name weighing three times a body or comment. */
const FIELDS = ['title^3', 'name^3', 'body', 'text']

/** The fields whose highlights a hit has, in the order they are given. */
const HIGHLIGHTED = ['title', 'name', 'body', 'text']

/** The names of the record types in the index and in cursors. */
const TYPE_NAMES: Partial<Record<RecordType, string>> = { RECORD_TYPE_POST: 'post', RECORD_TYPE_COMMENT: 'comment', RECORD_TYPE_USER: 'user' }

export const typeName = (type: RecordType): string | undefined => TYPE_NAMES[type]

const recordType = (name: string): RecordType => (Object.entries(TYPE_NAMES).find(([, typeName]) => typeName === name)?.[0] as RecordType) ?? 'RECORD_TYPE_UNSPECIFIED'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i
const BASE64URL = /^[A-Za-z0-9_-]+$/

type Sort = 'relevance' | 'newest'

/** A search, checked. */
export interface Query {
  text: string
  types: string[]
  author?: string
  from?: Date
  to?: Date
  sort: Sort
  size: number
  after?: unknown[]
  viewer?: string
}

const parseTime = (value?: string): Date | undefined => {
  if (!value) return undefined

  const time = new Date(value)

  if (!RFC3339.test(value) || Number.isNaN(time.getTime())) throw invalidArgument(ERROR_MESSAGES.INVALID_DATE)

  return time
}

/** Where a page of results ends: the sort values of its last hit, under the order they were sorted by. */
export const encodeCursor = (sort: Sort, after: unknown[] = []): string => Buffer.from(JSON.stringify({ s: sort, a: after })).toString('base64url')

/**
 * The sort values of a cursor of this order: a score and a date (relevance), or a date (newest), then the record's
 * key.
 */
export const decodeCursor = (token: string, sort: Sort): unknown[] => {
  let decoded: { s?: unknown; a?: unknown }

  try {
    if (!BASE64URL.test(token)) throw new Error('not base64url')

    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  } catch {
    throw invalidArgument(ERROR_MESSAGES.INVALID_CURSOR)
  }

  const numbers = sort === 'relevance' ? 2 : 1
  const after = decoded?.a

  if (decoded?.s !== sort || !Array.isArray(after) || after.length !== numbers + 1) throw invalidArgument(ERROR_MESSAGES.INVALID_CURSOR)

  if (after.some((value, i) => (i < numbers ? typeof value !== 'number' : typeof value !== 'string'))) throw invalidArgument(ERROR_MESSAGES.INVALID_CURSOR)

  return after
}

/** Checks a search: INVALID_ARGUMENT, with a message for the user, when it is not one. */
export const parseQuery = (input: SearchInput): Query => {
  const text = (input.query ?? '').trim()

  if (text === '' || [...text].length > MAX_QUERY_LENGTH) throw invalidArgument(ERROR_MESSAGES.INVALID_QUERY)

  const types = (input.types ?? []).map((type) => {
    const name = typeName(type)

    if (!name) throw invalidArgument(ERROR_MESSAGES.INVALID_TYPE)

    return name
  })

  if (input.author && !UUID.test(input.author)) throw invalidArgument(ERROR_MESSAGES.INVALID_AUTHOR)

  const from = parseTime(input.from)
  const to = parseTime(input.to)

  if (from && to && from.getTime() >= to.getTime()) throw invalidArgument(ERROR_MESSAGES.INVALID_RANGE)

  const size = input.first || DEFAULT_PAGE_SIZE

  if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) throw invalidArgument(ERROR_MESSAGES.INVALID_PAGE_SIZE)

  const sort: Sort = input.sort === 'SEARCH_SORT_NEWEST' ? 'newest' : 'relevance'

  return {
    text,
    types,
    author: input.author || undefined,
    from,
    to,
    sort,
    size,
    after: input.after ? decodeCursor(input.after, sort) : undefined,
    viewer: input.viewer || undefined
  }
}

const words = (text: string): string[] => text.split(/\s+/).filter(Boolean)

/**
 * Whether a query uses the syntax of simple_query_string ("phrase", -word, either|or, prefix*, (...)): it is then taken
 * as written, without forgiving typos.
 */
export const hasOperators = (text: string): boolean => /["|+*()~]/.test(text) || words(text).some((word) => word.startsWith('-'))

/**
 * The OpenSearch search of a query: what it may find (the filters), how it matches (the query), how the hits are
 * ordered and paged, and the highlights of each.
 */
export const searchBody = (q: Query): Record<string, unknown> => {
  // Drafts, and the comments on them, only for their owner
  const visible: object[] = [{ term: { draft: false } }, ...(q.viewer ? [{ term: { owner: q.viewer } }] : [])]
  const filters: object[] = [{ bool: { should: visible, minimum_should_match: 1 } }]

  if (q.types.length > 0) filters.push({ terms: { type: q.types } })

  if (q.author) filters.push({ term: { author: q.author } })

  if (q.from || q.to) filters.push({ range: { createdAt: { ...(q.from && { gte: q.from.toISOString() }), ...(q.to && { lt: q.to.toISOString() }) } } })

  // Every word, in any of the fields, as written (stemmed: "posts" finds "post"), and "a phrase" exactly
  const should: object[] = [
    {
      simple_query_string: {
        query: q.text,
        fields: FIELDS,
        default_operator: 'and',
        flags: 'AND|OR|NOT|PHRASE|PRECEDENCE|WHITESPACE|ESCAPE|PREFIX',
        quote_field_suffix: '.exact',
        lenient: true,
        boost: 2
      }
    }
  ]

  if (!hasOperators(q.text)) {
    const each = words(q.text)

    // Every word with a typo or two forgiven, by how long it is
    if (each.length <= MAX_FUZZY_TERMS) {
      should.push({ bool: { must: each.map((word) => ({ multi_match: { query: word, fields: FIELDS, fuzziness: 'AUTO', prefix_length: 1, max_expansions: 25 } })) } })
    }

    // The last word as the start of one, as the user types it
    should.push({ multi_match: { query: q.text, type: 'bool_prefix', fields: FIELDS, operator: 'and' } })
  }

  const sort: object[] = [...(q.sort === 'relevance' ? [{ _score: 'desc' }] : []), { createdAt: 'desc' }, { key: 'asc' }]
  const snippet = { fragment_size: SNIPPET_LENGTH, number_of_fragments: 1, no_match_size: SNIPPET_LENGTH }
  const whole = { number_of_fragments: 0 }

  return {
    // One more than the page, to know whether there is a next page
    size: q.size + 1,
    track_total_hits: true,
    track_scores: true,
    _source: ['type', 'id'],
    query: { bool: { filter: filters, should, minimum_should_match: 1 } },
    sort,
    highlight: {
      pre_tags: [HIGHLIGHT_PRE_TAG],
      post_tags: [HIGHLIGHT_POST_TAG],
      // The words of a phrase are matched in the .exact fields: highlighted in the fields themselves too
      require_field_match: false,
      fields: { title: whole, name: whole, body: snippet, text: snippet }
    },
    ...(q.after && { search_after: q.after })
  }
}

/** Splits a highlighted fragment into the text between the matches and the matches. */
export const highlightParts = (fragment: string): HighlightPart[] => {
  const parts: HighlightPart[] = []
  let rest = fragment

  while (rest !== '') {
    const start = rest.indexOf(HIGHLIGHT_PRE_TAG)

    if (start < 0) {
      parts.push({ text: rest, match: false })
      break
    }

    if (start > 0) parts.push({ text: rest.slice(0, start), match: false })

    rest = rest.slice(start + HIGHLIGHT_PRE_TAG.length)

    let end = rest.indexOf(HIGHLIGHT_POST_TAG)
    if (end < 0) end = rest.length

    const last = parts.at(-1)

    // Matches that touch (two words of a phrase) are one part
    if (last?.match && start === 0) last.text += rest.slice(0, end)
    else parts.push({ text: rest.slice(0, end), match: true })

    rest = rest.slice(end)
    if (rest.startsWith(HIGHLIGHT_POST_TAG)) rest = rest.slice(HIGHLIGHT_POST_TAG.length)
  }

  return parts
}

/** The page of results of an OpenSearch answer. */
export const searchPayload = (q: Query, result: SearchResponse): SearchPayload => {
  const hits = result.hits.hits

  return {
    totalCount: result.hits.total.value,
    hasNextPage: hits.length > q.size,
    hits: hits.slice(0, q.size).map((hit: OpenSearchHit) => ({
      type: recordType(hit._source.type),
      id: hit._source.id,
      score: hit._score ?? 0,
      cursor: encodeCursor(q.sort, hit.sort),
      highlights: HIGHLIGHTED.filter((field) => hit.highlight?.[field]?.length).map((field) => ({ field, parts: highlightParts(hit.highlight![field][0]) }))
    }))
  }
}
