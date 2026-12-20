import { describe, expect, it, vi } from 'vitest'

import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

import { Prisma } from '../generated/prisma/client'
import { PrismaService } from '../prisma/prisma.service'
import { DEFAULT_PAGE_SIZE, SearchFeed, SearchSource } from './search-feed'
import { SearchFeedController } from './search-feed.controller'

interface Row {
  id: string
  text: string
}

const setup = (queued: { seq: bigint; record: string }[] = []) => {
  const prisma = {
    searchOutbox: { findMany: vi.fn().mockResolvedValue(queued), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    $queryRaw: vi.fn().mockResolvedValue([{ last: 42n }]),
    qualified: (table: string) => `"public"."${table}"`
  }
  const source: SearchSource<Row> = {
    table: 'records',
    load: vi.fn(async (ids: string[]) => ids.filter((id) => id !== 'gone').map((id) => ({ id, text: `text of ${id}` }))),
    document: ({ id, text }) => ({ type: 'RECORD_TYPE_COMMENT', id, createdAt: '2026-12-17T00:00:00.000Z', draft: false, text })
  }
  const feed = new SearchFeed(prisma as unknown as PrismaService, source)

  return { prisma, source, feed, controller: new SearchFeedController(feed) }
}

const code = (error: unknown) => (error as RpcException).getError() as { code: status }

describe('SearchFeed', () => {
  it('lists the oldest changes, each with its record as it is now, and none for a record deleted since', async () => {
    const { prisma, source, controller } = setup([
      { seq: 7n, record: 'a' },
      { seq: 8n, record: 'gone' },
      { seq: 9n, record: 'a' }
    ])

    const { changes } = await controller.listChanges({})

    expect(prisma.searchOutbox.findMany).toHaveBeenCalledWith({ orderBy: { seq: 'asc' }, take: DEFAULT_PAGE_SIZE })
    expect(source.load).toHaveBeenCalledWith(['a', 'gone'])
    expect(changes).toEqual([
      { sequence: '7', id: 'a', document: expect.objectContaining({ id: 'a', text: 'text of a' }) },
      { sequence: '8', id: 'gone', document: undefined },
      { sequence: '9', id: 'a', document: expect.objectContaining({ id: 'a' }) }
    ])
  })

  it('reads nothing more when the queue is empty', async () => {
    const { source, feed } = setup()

    await expect(feed.listChanges(10)).resolves.toEqual([])
    expect(source.load).not.toHaveBeenCalled()
  })

  it('refuses a page size out of range', async () => {
    const { feed } = setup()

    for (const size of [-1, 1001, 1.5]) await expect(feed.listChanges(size)).rejects.toSatisfy((error) => code(error).code === status.INVALID_ARGUMENT)
  })

  it('acknowledges changes one by one, whatever form their int64 sequences take (a Long without the longs option)', async () => {
    const { prisma, controller } = setup()

    await expect(controller.ackChanges({ sequences: ['7', 8, { toString: () => '9007199254740993' }] })).resolves.toEqual({})

    expect(prisma.searchOutbox.deleteMany).toHaveBeenCalledWith({ where: { seq: { in: [7n, 8n, 9007199254740993n] } } })
  })

  it('acknowledges nothing for no sequences, and refuses too many or an invalid one', async () => {
    const { prisma, feed } = setup()

    await feed.ackChanges([])
    await feed.ackChanges(undefined)
    expect(prisma.searchOutbox.deleteMany).not.toHaveBeenCalled()

    await expect(feed.ackChanges(Array.from({ length: 1001 }, (_, i) => i))).rejects.toSatisfy((error) => code(error).code === status.INVALID_ARGUMENT)
    await expect(feed.ackChanges(['seven'])).rejects.toSatisfy((error) => code(error).code === status.INVALID_ARGUMENT)
  })

  it('queues every record again in one statement, in the schema of the service', async () => {
    const { prisma, controller } = setup()

    await expect(controller.queueReindex()).resolves.toEqual({ lastSequence: '42' })

    const [strings, ...values] = prisma.$queryRaw.mock.calls[0]

    expect(Prisma.sql(strings, ...values).text).toContain('INSERT INTO "public"."search_outbox" (record) SELECT id FROM "public"."records" ORDER BY created_at RETURNING seq')
  })
})
