import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { randomUUID } from 'crypto'

import { PrismaService } from '../prisma/prisma.service'
import { SearchFeed } from './search-feed'
import { postsSource } from './posts.source'

describe('SearchFeed of posts (PostgreSQL)', () => {
  let prisma: PrismaService
  let feed: SearchFeed<unknown>

  const queued = async () => (await feed.listChanges()).map(({ id, document }) => ({ id, document }))
  const ackAll = async () => feed.ackChanges((await feed.listChanges()).map(({ sequence }) => sequence))

  beforeAll(async () => {
    prisma = new PrismaService()
    await prisma.onModuleInit()
    feed = new SearchFeed(prisma, postsSource(prisma))
  })

  beforeEach(async () => {
    await prisma.post.deleteMany()
    await prisma.searchOutbox.deleteMany()
  })

  afterAll(async () => {
    await prisma.post.deleteMany()
    await prisma.searchOutbox.deleteMany()
    await prisma.onModuleDestroy()
  })

  it('queues a new post with the post as it is now', async () => {
    const author = randomUUID()
    const { id, createdAt } = await prisma.post.create({ data: { title: 'Hello', body: 'Words', published: false, author } })

    expect(await queued()).toEqual([{ id, document: { type: 'RECORD_TYPE_POST', id, author, createdAt: createdAt.toISOString(), draft: true, owner: author, title: 'Hello', body: 'Words' } }])
  })

  it('queues a change to what the index keeps, and only that', async () => {
    const { id } = await prisma.post.create({ data: { title: 'Before', body: 'b', published: false, author: randomUUID() } })
    await ackAll()

    await prisma.post.update({ where: { id }, data: { version: { increment: 1 } } })
    expect(await queued()).toEqual([])

    await prisma.post.update({ where: { id }, data: { published: true } })
    expect(await queued()).toEqual([{ id, document: expect.objectContaining({ title: 'Before', draft: false }) }])
  })

  it('queues a deleted post, without a document, and takes off the queue the changes acknowledged', async () => {
    const { id } = await prisma.post.create({ data: { title: 'Gone soon', published: true, author: randomUUID() } })
    await ackAll()

    await prisma.post.delete({ where: { id } })
    const [change] = await feed.listChanges()

    expect(change).toMatchObject({ id, document: undefined })

    await feed.ackChanges([change.sequence])
    expect(await queued()).toEqual([])
  })

  it('queues every post for a reindex, and returns the last sequence it queued', async () => {
    for (const title of ['one', 'two']) await prisma.post.create({ data: { title, published: true, author: randomUUID() } })
    await ackAll()

    const last = await feed.queueReindex()
    const changes = await feed.listChanges()

    expect(changes.map(({ document }) => document?.title)).toEqual(['one', 'two'])
    expect(changes.at(-1)?.sequence).toBe(last)
  })
})
