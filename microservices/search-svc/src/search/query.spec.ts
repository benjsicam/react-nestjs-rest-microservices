import { describe, expect, it } from 'vitest'

import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { ERROR_MESSAGES } from '../commons/error-messages'
import { decodeCursor, DEFAULT_PAGE_SIZE, encodeCursor, hasOperators, highlightParts, MAX_PAGE_SIZE, MAX_QUERY_LENGTH, parseQuery, Query, searchBody, searchPayload } from './query'
import { SearchInput } from './search.interface'

const query = (overrides: Partial<Query> = {}): Query => ({ text: 'go', types: [], sort: 'relevance', size: 20, ...overrides })

const refusal = (input: SearchInput) => {
  try {
    parseQuery(input)
  } catch (error) {
    return (error as RpcException).getError()
  }

  throw new Error('parseQuery accepted the search')
}

describe('parseQuery', () => {
  const relevanceCursor = encodeCursor('relevance', [1, 1.7e12, 'post:1'])

  it.each<[string, SearchInput, string]>([
    ['no query', { query: '   ' }, ERROR_MESSAGES.INVALID_QUERY],
    ['a query too long', { query: 'é'.repeat(MAX_QUERY_LENGTH + 1) }, ERROR_MESSAGES.INVALID_QUERY],
    ['an unknown type', { query: 'go', types: ['RECORD_TYPE_UNSPECIFIED'] }, ERROR_MESSAGES.INVALID_TYPE],
    ['an author not an id', { query: 'go', author: 'bob' }, ERROR_MESSAGES.INVALID_AUTHOR],
    ['a page too long', { query: 'go', first: MAX_PAGE_SIZE + 1 }, ERROR_MESSAGES.INVALID_PAGE_SIZE],
    ['a page of less than none', { query: 'go', first: -1 }, ERROR_MESSAGES.INVALID_PAGE_SIZE],
    ['a range backwards', { query: 'go', from: '2026-02-01T00:00:00Z', to: '2026-01-01T00:00:00Z' }, ERROR_MESSAGES.INVALID_RANGE],
    ['a date that is not one', { query: 'go', from: 'yesterday' }, ERROR_MESSAGES.INVALID_DATE],
    ['a date without its time', { query: 'go', to: '2026-01-01' }, ERROR_MESSAGES.INVALID_DATE],
    ['a cursor not base64', { query: 'go', after: '%%%' }, ERROR_MESSAGES.INVALID_CURSOR],
    ['a cursor not JSON', { query: 'go', after: Buffer.from('{').toString('base64url') }, ERROR_MESSAGES.INVALID_CURSOR],
    ['a cursor of another order', { query: 'go', sort: 'SEARCH_SORT_NEWEST', after: relevanceCursor }, ERROR_MESSAGES.INVALID_CURSOR],
    ['a cursor of other values', { query: 'go', after: encodeCursor('relevance', ['1', 2, 'post:1']) }, ERROR_MESSAGES.INVALID_CURSOR],
    ['a cursor too short', { query: 'go', after: encodeCursor('relevance', [1, 'post:1']) }, ERROR_MESSAGES.INVALID_CURSOR]
  ])('refuses %s', (_, input, message) => {
    expect(refusal(input)).toEqual({ code: status.INVALID_ARGUMENT, message })
  })

  it('reads a search', () => {
    expect(
      parseQuery({
        query: `  ${'é'.repeat(MAX_QUERY_LENGTH)} `,
        types: ['RECORD_TYPE_POST', 'RECORD_TYPE_USER'],
        from: '2026-01-01T00:00:00.000Z',
        sort: 'SEARCH_SORT_NEWEST',
        after: encodeCursor('newest', [1.7e12, 'user:1']),
        viewer: 'u1'
      })
    ).toEqual({
      text: 'é'.repeat(MAX_QUERY_LENGTH),
      types: ['post', 'user'],
      author: undefined,
      from: new Date('2026-01-01T00:00:00Z'),
      to: undefined,
      sort: 'newest',
      size: DEFAULT_PAGE_SIZE,
      after: [1.7e12, 'user:1'],
      viewer: 'u1'
    })
  })

  it('takes the relevance order and the default page size by default', () => {
    expect(parseQuery({ query: 'go', first: 0, author: '0198c3a4-5b6c-7d8e-9f00-112233445566' })).toMatchObject({ sort: 'relevance', size: DEFAULT_PAGE_SIZE, author: '0198c3a4-5b6c-7d8e-9f00-112233445566' })
  })
})

describe('searchBody', () => {
  const filters = (q: Query) => (searchBody(q).query as { bool: { filter: object[] } }).bool.filter

  it('finds drafts for their owner only', () => {
    expect(filters(query())).toContainEqual({ bool: { should: [{ term: { draft: false } }], minimum_should_match: 1 } })
    expect(filters(query({ viewer: 'u1' }))).toContainEqual({ bool: { should: [{ term: { draft: false } }, { term: { owner: 'u1' } }], minimum_should_match: 1 } })
  })

  it('forgives typos only in plain queries', () => {
    const plain = JSON.stringify(searchBody(query({ text: 'opensaerch tutorial' })).query)

    expect(plain).toContain('"fuzziness":"AUTO"')
    expect(plain).toContain('"type":"bool_prefix"')
    expect(plain).toContain('"quote_field_suffix":".exact"')

    for (const text of ['"exact phrase"', 'go -java', 'go | rust', 'open*']) {
      const written = JSON.stringify(searchBody(query({ text })).query)

      expect(written).not.toContain('fuzziness')
      expect(written).not.toContain('bool_prefix')
    }

    // A word with a hyphen inside is not an exclusion
    expect(hasOperators('e-mail address')).toBe(false)
  })

  it('matches more than ten words as written only', () => {
    expect(JSON.stringify(searchBody(query({ text: 'a b c d e f g h i j k' })).query)).not.toContain('fuzziness')
  })

  it('filters and sorts', () => {
    const body = searchBody(query({ size: 10, types: ['comment'], author: 'a1', from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-02-01T00:00:00Z'), after: [3.5, 1.7e12, 'comment:9'] }))

    expect((body.query as { bool: { filter: object[] } }).bool.filter).toEqual(expect.arrayContaining([{ terms: { type: ['comment'] } }, { term: { author: 'a1' } }, { range: { createdAt: { gte: '2026-01-01T00:00:00.000Z', lt: '2026-02-01T00:00:00.000Z' } } }]))
    expect(body.sort).toEqual([{ _score: 'desc' }, { createdAt: 'desc' }, { key: 'asc' }])
    expect(body.search_after).toEqual([3.5, 1.7e12, 'comment:9'])
    expect(body.size).toBe(11)

    const newest = searchBody(query({ size: 10, sort: 'newest', from: new Date('2026-01-01T00:00:00Z') }))

    expect(newest.sort).toEqual([{ createdAt: 'desc' }, { key: 'asc' }])
    expect(newest).not.toHaveProperty('search_after')
    expect(filters(query({ from: new Date('2026-01-01T00:00:00Z') }))).toContainEqual({ range: { createdAt: { gte: '2026-01-01T00:00:00.000Z' } } })
  })

  it('highlights with control characters, never HTML', () => {
    expect(searchBody(query()).highlight).toMatchObject({ pre_tags: ['\u0001'], post_tags: ['\u0002'] })
  })
})

describe('highlightParts', () => {
  it('splits a fragment into the text between the matches and the matches, joining matches that touch', () => {
    expect(highlightParts('Learn \u0001Go\u0002 and \u0001open\u0002\u0001search\u0002 today')).toEqual([
      { text: 'Learn ', match: false },
      { text: 'Go', match: true },
      { text: ' and ', match: false },
      { text: 'opensearch', match: true },
      { text: ' today', match: false }
    ])
    expect(highlightParts('plain')).toEqual([{ text: 'plain', match: false }])
    expect(highlightParts('\u0001unclosed')).toEqual([{ text: 'unclosed', match: true }])
  })
})

describe('searchPayload', () => {
  const hit = (id: string, score: number) => ({
    _score: score,
    _source: { type: 'post', id },
    sort: [score, 1.7e12, `post:${id}`],
    highlight: { body: ['\u0001go\u0002'], title: ['Go'] }
  })

  it('pages the hits, with their cursors and highlights', () => {
    const q = query({ size: 2 })
    const payload = searchPayload(q, { hits: { total: { value: 7 }, hits: [hit('a', 3), hit('b', 2), hit('c', 1)] } })

    expect(payload.totalCount).toBe(7)
    expect(payload.hasNextPage).toBe(true)
    expect(payload.hits).toHaveLength(2)
    expect(payload.hits[0]).toMatchObject({ type: 'RECORD_TYPE_POST', id: 'a', score: 3 })
    expect(payload.hits[0].highlights.map(({ field }) => field)).toEqual(['title', 'body'])
    expect(decodeCursor(payload.hits[1].cursor, 'relevance')).toEqual([2, 1.7e12, 'post:b'])

    expect(searchPayload(q, { hits: { total: { value: 2 }, hits: [hit('a', 3), hit('b', 2)] } }).hasNextPage).toBe(false)
  })

  it('scores a hit 0 when sorted by date, and knows no type it does not index', () => {
    const payload = searchPayload(query(), { hits: { total: { value: 1 }, hits: [{ _score: null, _source: { type: 'thing', id: 'x' }, sort: [1.7e12, 'thing:x'] }] } })

    expect(payload.hits[0]).toMatchObject({ type: 'RECORD_TYPE_UNSPECIFIED', score: 0, highlights: [] })
  })
})
