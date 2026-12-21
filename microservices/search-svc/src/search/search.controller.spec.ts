import { describe, expect, it, vi } from 'vitest'

import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { UnavailableError } from '../opensearch/opensearch'
import { SearchController } from './search.controller'
import { SearchIndex } from './search-index'

describe('SearchController', () => {
  const search = vi.fn()
  const controller = new SearchController({ alias: 'blog-search', openSearch: { search } } as unknown as SearchIndex)

  it('searches the read alias, for what the viewer may see, and answers a page', async () => {
    search.mockResolvedValue({ hits: { total: { value: 1 }, hits: [{ _score: 2, _source: { type: 'user', id: 'u1' }, sort: [2, 1.7e12, 'user:u1'], highlight: { name: ['\u0001Ada\u0002'] } }] } })

    const payload = await controller.search({ query: 'ada', viewer: 'u2' })

    expect(search).toHaveBeenCalledWith('blog-search', expect.objectContaining({ size: 21 }))
    expect(JSON.stringify(search.mock.calls[0][1])).toContain('{"term":{"owner":"u2"}}')
    expect(payload).toMatchObject({ totalCount: 1, hasNextPage: false, hits: [{ type: 'RECORD_TYPE_USER', id: 'u1', score: 2, highlights: [{ field: 'name', parts: [{ text: 'Ada', match: true }] }] }] })
  })

  it('refuses an invalid search before asking OpenSearch', async () => {
    search.mockClear()

    const error = await controller.search({ query: '' }).catch((error: unknown) => error)

    expect((error as RpcException).getError()).toEqual({ code: status.INVALID_ARGUMENT, message: 'The query must be 1 to 200 characters.' })
    expect(search).not.toHaveBeenCalled()
  })

  it('fails as OpenSearch does', async () => {
    search.mockRejectedValue(new UnavailableError(new Error('opensearch: ECONNREFUSED')))

    await expect(controller.search({ query: 'go' })).rejects.toBeInstanceOf(UnavailableError)
  })
})
