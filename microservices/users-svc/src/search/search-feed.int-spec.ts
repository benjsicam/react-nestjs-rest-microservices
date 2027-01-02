import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { randomUUID } from 'crypto'

import { PrismaService } from '../prisma/prisma.service'
import { SearchFeed } from './search-feed'
import { usersSource } from './users.source'

describe('SearchFeed of users (PostgreSQL)', () => {
  let prisma: PrismaService
  let feed: SearchFeed<unknown>

  const queued = async () => (await feed.listChanges()).map(({ id, document }) => ({ id, document }))
  const clear = async () => {
    await prisma.user.deleteMany({ where: { id: { not: null } } })
    await prisma.client.orm.public.SearchOutbox.where((change) => change.seq.isNotNull()).deleteAndCount()
  }
  const ackAll = async () => feed.ackChanges((await feed.listChanges()).map(({ sequence }) => sequence))
  const signUp = (name: string) => prisma.user.create({ name, email: `${randomUUID()}@example.com`, password: 'hash', age: 30 })

  beforeAll(async () => {
    prisma = new PrismaService()
    await prisma.onModuleInit()
    feed = new SearchFeed(prisma, usersSource(prisma))
  })

  beforeEach(async () => {
    await clear()
  })

  afterAll(async () => {
    await clear()
    await prisma.onModuleDestroy()
  })

  it('queues a new user by name: never their email', async () => {
    const { id, createdAt } = await signUp('Ada Lovelace')

    expect(await queued()).toEqual([{ id, document: { type: 'RECORD_TYPE_USER', id, createdAt: createdAt.toISOString(), draft: false, name: 'Ada Lovelace' } }])
  })

  it('queues a change of name, and nothing for a change of email, password or age', async () => {
    const { id } = await signUp('Ada')
    await ackAll()

    await prisma.user.update(id, { email: `${randomUUID()}@example.com`, password: 'other hash', age: 31 })
    expect(await queued()).toEqual([])

    await prisma.user.update(id, { name: 'Ada Lovelace' })
    expect(await queued()).toEqual([{ id, document: expect.objectContaining({ name: 'Ada Lovelace' }) }])
  })

  it('queues a deleted user, without a document', async () => {
    const { id } = await signUp('Gone soon')
    await ackAll()

    await prisma.user.deleteMany({ where: { id } })

    expect(await queued()).toEqual([{ id, document: undefined }])
  })

  it('queues every user for a reindex, and returns the last sequence it queued', async () => {
    for (const name of ['one', 'two']) await signUp(name)
    await ackAll()

    const last = await feed.queueReindex()
    const changes = await feed.listChanges()

    expect(changes.map(({ document }) => document?.name)).toEqual(['one', 'two'])
    expect(changes.at(-1)?.sequence).toBe(last)
  })
})
