import { beforeAll, describe, expect, it, vi } from 'vitest'

import { status } from '@grpc/grpc-js'
import { Logger } from '@nestjs/common'
import { RpcException } from '@nestjs/microservices'

import { createClient } from '../prisma/client'
import { PrismaService } from '../prisma/prisma.service'
import { fakePool } from '../testing/database'
import { DEFAULT_PAGE_SIZE, SearchFeed, SearchSource } from './search-feed'
import { SearchFeedController } from './search-feed.controller'

interface Row {
  id: string
  text: string
}

const setup = (rows: { seq?: string; record?: string; last?: string }[] = []) => {
  const { pool, statements } = fakePool({ rows })
  const source: SearchSource<Row> = {
    table: 'comments',
    load: vi.fn(async (ids: string[]) => ids.filter((id) => id !== 'gone').map((id) => ({ id, text: `text of ${id}` }))),
    document: ({ id, text }) => ({ type: 'RECORD_TYPE_COMMENT', id, createdAt: '2026-12-17T00:00:00.000Z', draft: false, text })
  }
  const feed = new SearchFeed({ client: createClient(pool) } as PrismaService, source)

  return { statements, source, feed, controller: new SearchFeedController(feed) }
}

const code = (error: unknown) => (error as RpcException).getError() as { code: status }

describe('SearchFeed', () => {
  // The tests have no database, which Prisma warns is not signed
  beforeAll(() => Logger.overrideLogger(false))

  it('lists the oldest changes, each with its record as it is now, and none for a record deleted since', async () => {
    const { statements, source, controller } = setup([
      { seq: '7', record: 'a' },
      { seq: '8', record: 'gone' },
      { seq: '9', record: 'a' }
    ])

    const { changes } = await controller.listChanges({})

    expect(statements).toEqual([{ text: expect.stringMatching(new RegExp(`FROM "public"."search_outbox" ORDER BY .*"seq" ASC LIMIT ${DEFAULT_PAGE_SIZE}$`)), values: [] }])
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
    const { statements, controller } = setup()

    await expect(controller.ackChanges({ sequences: ['7', 8, { toString: () => '9007199254740993' }] })).resolves.toEqual({})

    expect(statements).toEqual([{ text: expect.stringMatching(/^DELETE FROM "public"."search_outbox" WHERE .*"seq" IN/), values: ['7', '8', '9007199254740993'] }])
  })

  it('acknowledges nothing for no sequences, and refuses too many or an invalid one', async () => {
    const { statements, feed } = setup()

    await feed.ackChanges([])
    await feed.ackChanges(undefined)
    expect(statements).toEqual([])

    await expect(feed.ackChanges(Array.from({ length: 1001 }, (_, i) => i))).rejects.toSatisfy((error) => code(error).code === status.INVALID_ARGUMENT)
    await expect(feed.ackChanges(['seven'])).rejects.toSatisfy((error) => code(error).code === status.INVALID_ARGUMENT)
  })

  it('queues every record again in one statement', async () => {
    const { statements, controller } = setup([{ last: '42' }])

    await expect(controller.queueReindex()).resolves.toEqual({ lastSequence: '42' })

    expect(statements).toHaveLength(1)
    expect(statements[0].text).toMatch(/INSERT INTO public\.search_outbox \(record\) \(?SELECT .*"id".* FROM "public"\."comments".* ORDER BY .*"created_at".*RETURNING seq/s)
  })
})
