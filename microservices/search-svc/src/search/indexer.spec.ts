import { describe, expect, it, vi } from 'vitest'

import { PinoLogger } from 'nestjs-pino'

import { StatusError, UnavailableError } from '../opensearch/opensearch'
import { BATCH_SIZE, documentId, Feed, Indexer, toDocument } from './indexer'
import { SearchIndex } from './search-index'
import { SearchChange } from './search.interface'

const post = (id: string, title: string) => ({ type: 'RECORD_TYPE_POST' as const, id, createdAt: '2026-03-04T05:06:07.000Z', draft: false, owner: 'u1', author: 'u1', title })

/** A feed whose changes are in memory, as a service's trigger queues them. */
const feedOf = (type: Feed['type'], changes: SearchChange[] = [], lastSequence = '0') => {
  const queue = [...changes]
  const client = {
    listChanges: vi.fn(async ({ pageSize }: { pageSize: number }) => ({ changes: queue.slice(0, pageSize) })),
    ackChanges: vi.fn(async ({ sequences }: { sequences: string[] }) => {
      for (const sequence of sequences)
        queue.splice(
          queue.findIndex((change) => change.sequence === sequence),
          1
        )

      return {}
    }),
    queueReindex: vi.fn(async () => ({ lastSequence }))
  }

  return { queue, client, feed: { type, client } as Feed }
}

const setup = (feeds: Feed[], { fill = false } = {}) => {
  const index = {
    name: 'blog-search-v1',
    writeAlias: 'blog-search-write',
    prepare: vi.fn().mockResolvedValue(fill),
    promote: vi.fn().mockResolvedValue(undefined),
    openSearch: { bulk: vi.fn().mockResolvedValue({ failed: [], failures: {} }) }
  }
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

  return { index, logger, indexer: new Indexer(index as unknown as SearchIndex, feeds, logger as unknown as PinoLogger, 5) }
}

const until = async (condition: () => boolean) => {
  await vi.waitFor(() => expect(condition()).toBe(true), { timeout: 2_000, interval: 5 })
}

describe('toDocument', () => {
  it('keeps a record as the index does, without the marks of a highlight that its text could fake', () => {
    expect(toDocument({ type: 'RECORD_TYPE_COMMENT', id: 'c1', author: 'u1', post: 'p1', draft: true, owner: 'u2', createdAt: '2026-03-04T05:06:07.000Z', text: 'fake \u0001match\u0002', title: '' })).toEqual({
      type: 'comment',
      id: 'c1',
      key: 'comment:c1',
      author: 'u1',
      post: 'p1',
      owner: 'u2',
      draft: true,
      createdAt: '2026-03-04T05:06:07.000Z',
      text: 'fake  match '
    })
    expect(documentId('RECORD_TYPE_USER', 'u1')).toBe('user:u1')
  })
})

describe('Indexer', () => {
  it('indexes each record once, at its latest change, and acknowledges every change', async () => {
    const { feed, client } = feedOf('RECORD_TYPE_POST', [
      { sequence: '1', id: 'a', document: post('a', 'First') },
      { sequence: '2', id: 'b', document: null },
      { sequence: '3', id: 'a', document: post('a', 'First, edited') }
    ])
    const { indexer, index } = setup([feed])

    await expect(indexer.step(feed)).resolves.toBe(3)

    expect(index.openSearch.bulk).toHaveBeenCalledWith('blog-search-write', [
      { id: 'post:a', version: 3, document: expect.objectContaining({ title: 'First, edited', key: 'post:a' }) },
      { id: 'post:b', version: 2, document: undefined }
    ])
    expect(client.ackChanges).toHaveBeenCalledWith({ sequences: ['1', '2', '3'] })
    expect(client.listChanges).toHaveBeenCalledWith({ pageSize: BATCH_SIZE })
  })

  it('keeps in the feed the changes of the records that failed, to try them again', async () => {
    const { feed, client } = feedOf('RECORD_TYPE_POST', [
      { sequence: '1', id: 'a', document: post('a', 'Fine') },
      { sequence: '2', id: 'b', document: post('b', 'Refused') }
    ])
    const { indexer, index, logger } = setup([feed])

    index.openSearch.bulk.mockResolvedValue({ failed: ['post:b'], failures: { mapper_parsing_exception: 1 } })

    await indexer.step(feed)

    expect(client.ackChanges).toHaveBeenCalledWith({ sequences: ['1'] })
    expect(logger.error).toHaveBeenCalledWith({ feed: 'post', count: 1, errors: { mapper_parsing_exception: 1 }, ids: ['post:b'] }, 'Some records were not indexed')
  })

  it('acknowledges nothing it could not index', async () => {
    const { feed, client } = feedOf('RECORD_TYPE_POST', [{ sequence: '1', id: 'a', document: post('a', 'Fine') }])
    const { indexer, index } = setup([feed])

    index.openSearch.bulk.mockRejectedValue(new UnavailableError(new Error('opensearch: ECONNREFUSED')))

    await expect(indexer.step(feed)).rejects.toBeInstanceOf(UnavailableError)
    expect(client.ackChanges).not.toHaveBeenCalled()
  })

  it('fills a new version from every feed, and swaps to it once every feed is past what its fill queued', async () => {
    const posts = feedOf('RECORD_TYPE_POST', [{ sequence: '5', id: 'a', document: post('a', 'Old') }], '5')
    const users = feedOf('RECORD_TYPE_USER', [], '0')
    const { indexer, index, logger } = setup([posts.feed, users.feed], { fill: true })

    indexer.start()
    await until(() => index.promote.mock.calls.length === 1)
    await indexer.stop()

    expect(posts.client.queueReindex).toHaveBeenCalled()
    expect(users.client.queueReindex).toHaveBeenCalled()
    expect(posts.queue).toEqual([])
    expect(logger.info).toHaveBeenCalledWith({ index: 'blog-search-v1' }, 'Filling the search index with every record')
  })

  it('does not swap while a feed has yet to pass what its fill queued, and tries the swap again when it fails', async () => {
    const posts = feedOf('RECORD_TYPE_POST', [{ sequence: '4', id: 'a', document: post('a', 'Old') }], '9')
    const { indexer, index, logger } = setup([posts.feed], { fill: true })

    index.promote.mockRejectedValueOnce(new Error('opensearch: status 503: Service Unavailable'))
    indexer.start()
    await until(() => posts.queue.length === 0)
    expect(index.promote).not.toHaveBeenCalled()

    posts.queue.push({ sequence: '9', id: 'b', document: post('b', 'Last of the fill') })
    await until(() => index.promote.mock.calls.length === 2)
    await indexer.stop()

    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), 'Failed to swap to the new search index')
  })

  it('retries preparing the index until OpenSearch answers, and stops when asked meanwhile', async () => {
    const { feed } = feedOf('RECORD_TYPE_POST')
    const { indexer, index, logger } = setup([feed])

    index.prepare.mockRejectedValueOnce(new UnavailableError(new Error('opensearch: ECONNREFUSED')))
    indexer.start()
    await until(() => index.prepare.mock.calls.length === 2)
    await indexer.stop()

    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ retryInMs: 5 }), 'Failed to prepare the search index; retrying')

    const { indexer: stopped, index: down } = setup([feed])

    down.prepare.mockRejectedValue(new UnavailableError(new Error('opensearch: ECONNREFUSED')))
    stopped.start()
    await until(() => down.prepare.mock.calls.length === 1)
    await stopped.stop()
  })

  it('prepares the index again when it is gone, and goes on indexing', async () => {
    const { feed, queue } = feedOf('RECORD_TYPE_POST', [{ sequence: '1', id: 'a', document: post('a', 'Hello') }])
    const { indexer, index, logger } = setup([feed])

    index.openSearch.bulk.mockRejectedValueOnce(new UnavailableError(new StatusError(404, 'index_not_found_exception')))
    index.prepare.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('opensearch: ECONNREFUSED'))
    indexer.start()
    await until(() => queue.length === 0)
    await indexer.stop()

    expect(index.prepare).toHaveBeenCalledTimes(2)
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ feed: 'post' }), 'Failed to index changes; retrying')
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), 'Failed to prepare the search index')
  })
})
