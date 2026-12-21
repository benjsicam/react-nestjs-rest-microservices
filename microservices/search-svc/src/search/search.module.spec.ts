import { afterEach, describe, expect, it, vi } from 'vitest'

import { ClientProxyFactory } from '@nestjs/microservices'
import { of } from 'rxjs'

import { Indexer } from './indexer'
import { ConnectedFeed, FEED_TIMEOUT_MS, feedClient, SearchModule } from './search.module'

describe('SearchModule', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reads a feed over gRPC, with int64 sequences as strings and a deadline on each call', async () => {
    const service = { listChanges: vi.fn(() => of({ changes: [] })), ackChanges: vi.fn(() => of({})), queueReindex: vi.fn(() => of({ lastSequence: '7' })) }
    const getService = vi.fn(() => service)
    const close = vi.fn()
    const create = vi.spyOn(ClientProxyFactory, 'create').mockReturnValue({ getService, close } as never)

    const client = feedClient('posts-svc:50051')

    await expect(client.listChanges({ pageSize: 500 })).resolves.toEqual({ changes: [] })
    await expect(client.ackChanges({ sequences: ['1'] })).resolves.toEqual({})
    await expect(client.queueReindex({})).resolves.toEqual({ lastSequence: '7' })

    expect(getService).toHaveBeenCalledTimes(1)
    expect(getService).toHaveBeenCalledWith('SearchFeedService')
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ url: 'posts-svc:50051', package: 'search', loader: expect.objectContaining({ longs: String, enums: String }) }) }))
    expect(FEED_TIMEOUT_MS).toBe(30_000)

    client.close()

    expect(close).toHaveBeenCalled()
  })

  it('starts the indexer once the application is up, and stops it before it shuts down, then closes the feeds', async () => {
    const order: string[] = []
    const indexer = { start: vi.fn(), stop: vi.fn(async () => void order.push('stop')) }
    const feed = (type: ConnectedFeed['type']) => ({ type, client: { close: vi.fn(() => void order.push(`close ${type}`)) } }) as unknown as ConnectedFeed
    const module = new SearchModule(indexer as unknown as Indexer, [feed('RECORD_TYPE_USER'), feed('RECORD_TYPE_POST')])

    module.onApplicationBootstrap()
    await module.beforeApplicationShutdown()

    expect(indexer.start).toHaveBeenCalled()
    expect(order).toEqual(['stop', 'close RECORD_TYPE_USER', 'close RECORD_TYPE_POST'])
  })

  it('closes the feeds even when the indexer fails to stop', async () => {
    const indexer = { start: vi.fn(), stop: vi.fn().mockRejectedValue(new Error('stuck')) }
    const close = vi.fn()
    const module = new SearchModule(indexer as unknown as Indexer, [{ type: 'RECORD_TYPE_USER', client: { close } } as unknown as ConnectedFeed])

    await expect(module.beforeApplicationShutdown()).rejects.toThrow('stuck')
    expect(close).toHaveBeenCalled()
  })
})
