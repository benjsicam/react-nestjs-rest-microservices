// search-svc against a real OpenSearch (TEST_OPENSEARCH_URL, such as http://localhost:9200), with feeds that keep their
// records in memory. The services' own feeds, with their triggers, have integration tests of their own.
import { afterEach, describe, expect, it, vi } from 'vitest'

import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'
import { PinoLogger } from 'nestjs-pino'

import { toRpcError } from '../commons/rpc-errors'
import { OpenSearch } from '../opensearch/opensearch'
import { Feed, FeedClient, Indexer } from './indexer'
import { SearchController } from './search.controller'
import { definition, moveAlias, SearchIndex } from './search-index'
import { RecordType, SearchChange, SearchDocument, SearchInput } from './search.interface'

const url = process.env.TEST_OPENSEARCH_URL

/** A search feed whose records are in memory: each change is queued, as a service's trigger queues it. */
class MemoryFeed implements FeedClient {
  private last = 0
  readonly records = new Map<string, SearchDocument>()
  private readonly created: string[] = []
  queue: { sequence: number; id: string }[] = []

  private queueChange(id: string): void {
    this.queue.push({ sequence: ++this.last, id })
  }

  put(document: SearchDocument): void {
    if (!this.records.has(document.id)) this.created.push(document.id)

    this.records.set(document.id, document)
    this.queueChange(document.id)
  }

  remove(id: string): void {
    this.records.delete(id)
    this.queueChange(id)
  }

  async listChanges({ pageSize }: { pageSize: number }): Promise<{ changes: SearchChange[] }> {
    return { changes: this.queue.slice(0, pageSize).map(({ sequence, id }) => ({ sequence: String(sequence), id, document: this.records.get(id) && { ...this.records.get(id)! } })) }
  }

  async ackChanges({ sequences }: { sequences: string[] }): Promise<object> {
    this.queue = this.queue.filter(({ sequence }) => !sequences.includes(String(sequence)))

    return {}
  }

  async queueReindex(): Promise<{ lastSequence: string }> {
    let last = 0

    for (const id of this.created.filter((id) => this.records.has(id))) {
      this.queueChange(id)
      last = this.last
    }

    return { lastSequence: String(last) }
  }
}

let clock = Date.now()

/** A creation time, a millisecond after the previous one, so that the newest first order is certain. */
const now = () => new Date((clock += 1)).toISOString()

const running: Indexer[] = []
const indices: SearchIndex[] = []

/** Three feeds, and a search-svc over a test index of its own. */
const setup = () => {
  const openSearch = new OpenSearch({ url: url! })
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as PinoLogger
  const index = new SearchIndex(openSearch, `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, logger)
  const feeds = new Map<RecordType, MemoryFeed>([
    ['RECORD_TYPE_POST', new MemoryFeed()],
    ['RECORD_TYPE_COMMENT', new MemoryFeed()],
    ['RECORD_TYPE_USER', new MemoryFeed()]
  ])
  const indexer = new Indexer(
    index,
    [...feeds].map(([type, client]): Feed => ({ type, client })),
    logger,
    50
  )
  const controller = new SearchController(index)
  let ids = 0
  const id = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`

  indices.push(index)

  const blog = {
    index,
    feeds,
    run: () => {
      running.push(indexer)
      indexer.start()
    },
    user: (name: string): SearchDocument => {
      const document: SearchDocument = { type: 'RECORD_TYPE_USER', id: id(), createdAt: now(), name }
      feeds.get('RECORD_TYPE_USER')!.put(document)

      return document
    },
    post: (author: SearchDocument, title: string, body: string, published: boolean): SearchDocument => {
      const document: SearchDocument = { type: 'RECORD_TYPE_POST', id: id(), author: author.id, createdAt: now(), draft: !published, owner: author.id, title, body }
      feeds.get('RECORD_TYPE_POST')!.put(document)

      return document
    },
    comment: (author: SearchDocument, on: SearchDocument, text: string): SearchDocument => {
      const document: SearchDocument = { type: 'RECORD_TYPE_COMMENT', id: id(), author: author.id, post: on.id, createdAt: now(), draft: on.draft, owner: on.owner, text }
      feeds.get('RECORD_TYPE_COMMENT')!.put(document)

      return document
    },
    search: (input: SearchInput) => controller.search(input),
    /** Waits until a search finds want, in order, as the indexer catches up (the index may not even exist at first). */
    eventually: async (input: SearchInput, ...want: SearchDocument[]) => {
      const keys = want.map(({ type, id }) => `${type} ${id}`)

      await vi.waitFor(
        async () => {
          const { hits } = await controller.search(input)

          expect(hits.map(({ type, id }) => `${type} ${id}`)).toEqual(keys)
        },
        { timeout: 20_000, interval: 100 }
      )
    }
  }

  return blog
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((indexer) => indexer.stop()))
  await Promise.all(indices.splice(0).map((index) => index.openSearch.delete(`${index.alias}-v*`).catch(() => undefined)))
})

describe.skipIf(!url)('search-svc (OpenSearch)', () => {
  it('finds what the feeds hold, as they change, and only what the viewer may see', async () => {
    const b = setup()
    b.run()

    const [ada, grace] = [b.user('Ada Lovelace'), b.user('Grace Hopper')]
    const guide = b.post(ada, 'Learning OpenSearch', 'A gentle tour of the search engine, from analyzers to relevance.', true)
    const secret = b.post(ada, 'Secret plans', 'Nobody else may read the analytical engine plans.', false)
    const praise = b.comment(grace, guide, 'Great introduction to search engines!')
    const note = b.comment(ada, secret, 'A note on the secret engine')

    // Posts by their words, forgiving typos and finishing the last word
    await b.eventually({ query: 'opensearch' }, guide)
    await b.eventually({ query: 'opensaerch' }, guide)
    await b.eventually({ query: 'learning opens' }, guide)

    // Exact phrases only as written
    await b.eventually({ query: '"great introduction"' }, praise)
    await b.eventually({ query: '"introduction great"' })

    // Users by name
    await b.eventually({ query: 'grace' }, grace)

    // Drafts and their comments for their author only
    await b.eventually({ query: 'secret' })
    await b.eventually({ query: 'secret', viewer: grace.id })
    await b.eventually({ query: 'secret', viewer: ada.id, sort: 'SEARCH_SORT_NEWEST' }, note, secret)

    // By type, author and date
    await b.eventually({ query: 'engine', types: ['RECORD_TYPE_COMMENT'] }, praise)
    await b.eventually({ query: 'engine', author: ada.id }, guide)
    await b.eventually({ query: 'engine', from: praise.createdAt }, praise)
    await b.eventually({ query: 'engine', to: praise.createdAt }, guide)

    // The matches highlighted
    const { hits } = await b.search({ query: 'opensearch tour' })

    expect(hits).toHaveLength(1)
    expect(hits[0].highlights.map(({ field }) => field)).toEqual(['title', 'body'])
    expect(hits[0].highlights[0].parts).toEqual([
      { text: 'Learning ', match: false },
      { text: 'OpenSearch', match: true }
    ])
    expect(hits[0].highlights[1].parts).toContainEqual({ text: 'tour', match: true })

    // Pages, with cursors
    const first = await b.search({ query: 'search', first: 1 })

    expect([first.hits.length, first.totalCount, first.hasNextPage]).toEqual([1, 2, true])

    const second = await b.search({ query: 'search', first: 1, after: first.hits[0].cursor })

    expect([second.hits.length, second.hasNextPage]).toEqual([1, false])
    expect([first.hits[0].id, second.hits[0].id].sort()).toEqual([guide.id, praise.id].sort())

    // Edits, unpublishing and deletes
    b.feeds.get('RECORD_TYPE_POST')!.put({ ...guide, title: 'Mastering OpenSearch' })
    await b.eventually({ query: 'mastering' }, guide)
    await b.eventually({ query: 'learning' })

    b.feeds.get('RECORD_TYPE_COMMENT')!.put({ ...praise, draft: true })
    await b.eventually({ query: 'introduction' })
    await b.eventually({ query: 'introduction', viewer: ada.id }, praise)

    b.feeds.get('RECORD_TYPE_USER')!.remove(grace.id)
    await b.eventually({ query: 'hopper' })
  })

  it('fills a new index version while the previous one serves, swaps to it, and fills it again when it is deleted', async () => {
    const b = setup()

    // Records from before search-svc, and an index of an older version that searches use meanwhile
    const ada = b.user('Ada Lovelace')
    const guide = b.post(ada, 'Analytical engines', 'Notes on the engine.', true)

    for (const feed of b.feeds.values()) feed.queue = []

    const old = `${b.index.alias}-v0`

    await b.index.openSearch.create(old, definition)
    await b.index.openSearch.updateAliases(moveAlias(b.index.alias, [], old))

    b.run()

    await b.eventually({ query: 'analytical' }, guide)
    await b.eventually({ query: 'lovelace' }, ada)
    await vi.waitFor(async () => expect(await b.index.openSearch.aliased(b.index.alias)).toEqual([b.index.name]), { timeout: 10_000 })
    // Deleted last, a moment after searches use the new version
    await vi.waitFor(async () => expect(await b.index.openSearch.exists(old)).toBe(false), { timeout: 10_000 })

    // An index deleted under search-svc is created and filled again
    await b.index.openSearch.delete(b.index.name)

    const difference = b.post(ada, 'Difference engines', 'More notes.', true)

    await b.eventually({ query: 'engines', sort: 'SEARCH_SORT_NEWEST' }, difference, guide)
  })

  it('finishes a fill that stopped: a version that serves but was never marked filled is filled again', async () => {
    const b = setup()

    const ada = b.user('Ada Lovelace')
    const guide = b.post(ada, 'Analytical engines', 'Notes on the engine.', true)

    for (const feed of b.feeds.values()) feed.queue = []

    await b.index.openSearch.create(b.index.name, definition)
    await b.index.openSearch.updateAliases([...moveAlias(b.index.alias, [], b.index.name), ...moveAlias(b.index.writeAlias, [], b.index.name)])

    b.run()

    await b.eventually({ query: 'analytical' }, guide)
    await b.eventually({ query: 'lovelace' }, ada)
    await vi.waitFor(async () => expect(await b.index.openSearch.filled(b.index.name)).toBe(true), { timeout: 10_000 })
  })
})

describe('search-svc without OpenSearch', () => {
  it('is unavailable', async () => {
    const index = new SearchIndex(new OpenSearch({ url: 'http://127.0.0.1:1' }), 'blog-search', {} as PinoLogger)
    const error = await new SearchController(index).search({ query: 'go' }).catch((error: unknown) => error)

    expect((toRpcError(error) as RpcException).getError()).toEqual({ code: status.UNAVAILABLE, message: 'Search is unavailable.' })
  })
})
