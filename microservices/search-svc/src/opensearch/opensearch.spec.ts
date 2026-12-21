import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { isStatus, OpenSearch, StatusError, unavailable, UnavailableError } from './opensearch'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('OpenSearch', () => {
  const fetch = vi.fn()
  const openSearch = new OpenSearch({ url: 'http://opensearch:9200/' })
  const sent = (call = 0) => {
    const [url, init] = fetch.mock.calls[call]

    return { url, method: init.method, headers: init.headers, body: init.body }
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', fetch)
  })

  afterEach(() => {
    fetch.mockReset()
    vi.unstubAllGlobals()
  })

  it('refuses an invalid URL without quoting it, which may hold a password', () => {
    expect(() => new OpenSearch({ url: 'not a url, secret' })).toThrow(/^opensearch: invalid OPENSEARCH_URL$/)
  })

  it('sends the credentials in a header, from the URL or the variables, never in the URL', async () => {
    fetch.mockImplementation(async () => new Response(null))

    await new OpenSearch({ url: 'https://admin:p%40ss@opensearch:9200' }).ping()
    await new OpenSearch({ url: 'https://opensearch:9200', username: 'reader', password: 'secret' }).ping()
    await openSearch.ping()

    expect(sent(0)).toMatchObject({ url: 'https://opensearch:9200/', method: 'HEAD', headers: { authorization: `Basic ${Buffer.from('admin:p@ss').toString('base64')}` } })
    expect(sent(1).headers).toEqual({ authorization: `Basic ${Buffer.from('reader:secret').toString('base64')}` })
    expect(sent(2).headers).toEqual({})
  })

  it('sends JSON, and reads the JSON answer', async () => {
    fetch.mockResolvedValue(json({ hits: { total: { value: 0 }, hits: [] } }))

    await expect(openSearch.search('blog-search', { size: 1 })).resolves.toEqual({ hits: { total: { value: 0 }, hits: [] } })
    expect(sent()).toEqual({ url: 'http://opensearch:9200/blog-search/_search', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"size":1}' })
  })

  it('keeps the type of an error answer, not its reason, which can quote a query', async () => {
    fetch.mockResolvedValueOnce(json({ error: { type: 'parsing_exception', reason: 'secret words' } }, 400))
    fetch.mockResolvedValueOnce(json({ error: 'alias [blog-search] missing' }, 404))

    const parsing = await openSearch.request('search', 'blog-search', 'POST', '/blog-search/_search', {}).catch((error: unknown) => error)
    const missing = await openSearch.request('indices.get_alias', 'blog-search', 'GET', '/_alias/blog-search').catch((error: unknown) => error)

    expect(parsing).toEqual(new StatusError(400, 'parsing_exception'))
    expect((parsing as Error).message).toBe('opensearch: status 400: parsing_exception')
    expect(missing).toMatchObject({ status: 404, type: 'Not Found' })
  })

  it('sends a request again while a node is overloaded or out of reach, and gives up after two retries', async () => {
    fetch
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({}, 429))
      .mockResolvedValueOnce(json({ acknowledged: true }))

    await expect(openSearch.request('indices.delete', 'old', 'DELETE', '/old')).resolves.toEqual({ acknowledged: true })
    expect(fetch).toHaveBeenCalledTimes(3)

    fetch.mockReset()
    fetch.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))

    await expect(openSearch.ping()).rejects.toThrow(new UnavailableError(new Error('opensearch: ECONNREFUSED')))
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('says that a request timed out, and does not send it again', async () => {
    fetch.mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))

    await expect(openSearch.request('ping', 'cluster', 'HEAD', '/')).rejects.toThrow('opensearch: no answer within 5000 ms')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('makes searches unavailable when the cluster is out of reach, overloaded or has no index, but not when it refuses the search', async () => {
    expect(unavailable(new StatusError(400, 'parsing_exception'))).toBeInstanceOf(StatusError)

    for (const error of [new StatusError(404, 'index_not_found_exception'), new StatusError(429, 'Too Many Requests'), new StatusError(503, 'Service Unavailable'), new Error('opensearch: ECONNREFUSED')]) {
      expect(unavailable(error)).toBeInstanceOf(UnavailableError)
    }

    const wrapped = new UnavailableError(new StatusError(404, 'index_not_found_exception'))

    expect(unavailable(wrapped)).toBe(wrapped)
    expect(isStatus(wrapped, 404)).toBe(true)
    expect(isStatus(wrapped, 400)).toBe(false)
    expect(new UnavailableError('down').message).toBe('opensearch: unavailable: down')
  })

  describe('bulk', () => {
    it('indexes and deletes at external versions, in NDJSON, only through the alias', async () => {
      fetch.mockResolvedValue(json({ items: [{ index: { _id: 'post:1', status: 201 } }, { delete: { _id: 'post:2', status: 200 } }] }))

      await expect(
        openSearch.bulk('blog-search-write', [
          { id: 'post:1', version: 7, document: { title: 'Hello' } },
          { id: 'post:2', version: 8 }
        ])
      ).resolves.toEqual({ failed: [], failures: {} })

      expect(sent()).toEqual({
        url: 'http://opensearch:9200/blog-search-write/_bulk?require_alias=true',
        method: 'POST',
        headers: { 'content-type': 'application/x-ndjson' },
        body: '{"index":{"_id":"post:1","version":7,"version_type":"external"}}\n{"title":"Hello"}\n{"delete":{"_id":"post:2","version":8,"version_type":"external"}}\n'
      })
    })

    it('counts the failures by type, but neither an older version nor the delete of a document never indexed', async () => {
      fetch.mockResolvedValue(
        json({
          items: [
            { index: { _id: 'post:1', status: 409, error: { type: 'version_conflict_engine_exception' } } },
            { delete: { _id: 'post:2', status: 404, result: 'not_found' } },
            { index: { _id: 'post:3', status: 400, error: { type: 'mapper_parsing_exception' } } },
            { index: { _id: 'post:4', status: 500 } }
          ]
        })
      )

      await expect(openSearch.bulk('blog-search-write', [])).resolves.toEqual({ failed: ['post:3', 'post:4'], failures: { mapper_parsing_exception: 1, '500': 1 } })
    })

    it('fails as a whole when the index is gone, to be created again', async () => {
      fetch.mockResolvedValue(json({ items: [{ index: { _id: 'post:1', status: 404, error: { type: 'index_not_found_exception' } } }] }))

      const error = await openSearch.bulk('blog-search-write', [{ id: 'post:1', version: 1, document: {} }]).catch((error: unknown) => error)

      expect(error).toBeInstanceOf(UnavailableError)
      expect(isStatus(error, 404)).toBe(true)
    })

    it('is unavailable when the cluster is', async () => {
      fetch.mockImplementation(async () => json({}, 500))

      await expect(openSearch.bulk('blog-search-write', [])).rejects.toBeInstanceOf(UnavailableError)
    })
  })

  describe('indices and aliases', () => {
    it('tells whether an index exists', async () => {
      fetch
        .mockResolvedValueOnce(new Response(null))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 401 }))

      await expect(openSearch.exists('blog-search-v1')).resolves.toBe(true)
      await expect(openSearch.exists('blog-search-v1')).resolves.toBe(false)
      await expect(openSearch.exists('blog-search-v1')).rejects.toMatchObject({ status: 401 })
    })

    it('creates an index, unless another replica just did', async () => {
      fetch
        .mockResolvedValueOnce(json({ acknowledged: true }))
        .mockResolvedValueOnce(json({ error: { type: 'resource_already_exists_exception' } }, 400))
        .mockResolvedValueOnce(json({ error: { type: 'illegal_argument_exception' } }, 400))

      await openSearch.create('blog-search-v1', { mappings: {} })
      await openSearch.create('blog-search-v1', { mappings: {} })
      await expect(openSearch.create('blog-search-v1', { mappings: {} })).rejects.toMatchObject({ type: 'illegal_argument_exception' })
      expect(sent()).toMatchObject({ url: 'http://opensearch:9200/blog-search-v1', method: 'PUT', body: '{"mappings":{}}' })
    })

    it('marks an index filled in its mapping, and reads the mark back', async () => {
      fetch
        .mockResolvedValueOnce(json({ acknowledged: true }))
        .mockResolvedValueOnce(json({ 'blog-search-v1': { mappings: { _meta: { filled: true } } } }))
        .mockResolvedValueOnce(json({ 'blog-search-v1': { mappings: {} } }))

      await openSearch.markFilled('blog-search-v1')
      await expect(openSearch.filled('blog-search-v1')).resolves.toBe(true)
      await expect(openSearch.filled('blog-search-v1')).resolves.toBe(false)
      expect(sent()).toMatchObject({ url: 'http://opensearch:9200/blog-search-v1/_mapping', method: 'PUT', body: '{"_meta":{"filled":true}}' })
    })

    it('lists the indices of an alias, none when it does not exist', async () => {
      fetch
        .mockResolvedValueOnce(json({ 'blog-search-v1': { aliases: { 'blog-search': {} } } }))
        .mockResolvedValueOnce(json({ error: 'alias [blog-search] missing', status: 404 }, 404))
        .mockResolvedValueOnce(json({}, 401))

      await expect(openSearch.aliased('blog-search')).resolves.toEqual(['blog-search-v1'])
      await expect(openSearch.aliased('blog-search')).resolves.toEqual([])
      await expect(openSearch.aliased('blog-search')).rejects.toMatchObject({ status: 401 })
    })

    it('moves aliases at once, deletes and refreshes indices', async () => {
      fetch.mockImplementation(async () => json({ acknowledged: true }))

      await openSearch.updateAliases([{ add: { index: 'blog-search-v1', alias: 'blog-search' } }])
      await openSearch.delete('blog-search-v0')
      await openSearch.refresh('blog-search')

      expect([sent(0), sent(1), sent(2)].map(({ method, url }) => `${method} ${url}`)).toEqual(['POST http://opensearch:9200/_aliases', 'DELETE http://opensearch:9200/blog-search-v0', 'POST http://opensearch:9200/blog-search/_refresh'])
      expect(sent(0).body).toBe('{"actions":[{"add":{"index":"blog-search-v1","alias":"blog-search"}}]}')
    })
  })
})
