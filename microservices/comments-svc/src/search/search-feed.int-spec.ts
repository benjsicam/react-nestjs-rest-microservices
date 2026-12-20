import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { randomUUID } from 'crypto'

import { PrismaService } from '../prisma/prisma.service'
import { SearchFeed } from './search-feed'
import { commentsSource } from './comments.source'

describe('SearchFeed of comments (PostgreSQL)', () => {
  let prisma: PrismaService
  let feed: SearchFeed<unknown>

  const queued = async () => (await feed.listChanges()).map(({ id, document }) => ({ id, document }))
  const ackAll = async () => feed.ackChanges((await feed.listChanges()).map(({ sequence }) => sequence))

  beforeAll(async () => {
    prisma = new PrismaService()
    await prisma.onModuleInit()
    feed = new SearchFeed(prisma, commentsSource(prisma))
  })

  beforeEach(async () => {
    await prisma.comment.deleteMany()
    await prisma.searchOutbox.deleteMany()
  })

  afterAll(async () => {
    await prisma.comment.deleteMany()
    await prisma.searchOutbox.deleteMany()
    await prisma.onModuleDestroy()
  })

  it('queues a new comment, in its own transaction, with the comment as it is now', async () => {
    const [author, post, owner] = [randomUUID(), randomUUID(), randomUUID()]
    const { id, createdAt } = await prisma.comment.create({ data: { text: 'First words', author, post, postDraft: true, postAuthor: owner } })

    expect(await queued()).toEqual([{ id, document: { type: 'RECORD_TYPE_COMMENT', id, author, post, createdAt: createdAt.toISOString(), draft: true, owner, text: 'First words' } }])
  })

  it('queues nothing for a transaction that rolls back', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.comment.create({ data: { text: 'Never', author: randomUUID(), post: randomUUID() } })
        throw new Error('rolled back')
      })
    ).rejects.toThrow('rolled back')

    expect(await queued()).toEqual([])
  })

  it('queues a change to what the index keeps, and only that', async () => {
    const { id } = await prisma.comment.create({ data: { text: 'Before', author: randomUUID(), post: randomUUID() } })
    await ackAll()

    await prisma.comment.update({ where: { id }, data: { version: { increment: 1 } } })
    expect(await queued()).toEqual([])

    await prisma.comment.update({ where: { id }, data: { text: 'After' } })
    await prisma.comment.updateMany({ where: { id }, data: { postDraft: true } })
    expect(await queued()).toEqual([
      { id, document: expect.objectContaining({ text: 'After', draft: true }) },
      { id, document: expect.objectContaining({ text: 'After', draft: true }) }
    ])
  })

  it('queues a deleted comment, without a document', async () => {
    const { id } = await prisma.comment.create({ data: { text: 'Gone soon', author: randomUUID(), post: randomUUID() } })
    await ackAll()

    await prisma.comment.delete({ where: { id } })

    expect(await queued()).toEqual([{ id, document: undefined }])
  })

  it('takes off the queue the changes acknowledged, and only them', async () => {
    for (const text of ['one', 'two', 'three']) await prisma.comment.create({ data: { text, author: randomUUID(), post: randomUUID() } })

    const [first, , third] = await feed.listChanges()
    await feed.ackChanges([first.sequence, third.sequence])

    expect((await feed.listChanges()).map(({ document }) => document?.text)).toEqual(['two'])
  })

  it('queues every comment for a reindex, and returns the last sequence it queued', async () => {
    for (const text of ['one', 'two']) await prisma.comment.create({ data: { text, author: randomUUID(), post: randomUUID() } })
    await ackAll()

    const last = await feed.queueReindex()
    const changes = await feed.listChanges()

    expect(changes.map(({ document }) => document?.text)).toEqual(['one', 'two'])
    expect(changes.at(-1)?.sequence).toBe(last)

    await ackAll()
    await expect(feed.queueReindex()).resolves.toMatch(/^\d+$/)
    await prisma.comment.deleteMany()
    await ackAll()
    await expect(feed.queueReindex()).resolves.toBe('0')
  })
})
