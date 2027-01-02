import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Pool } from 'pg'

import { PrismaService } from './prisma.service'

describe('PrismaService', () => {
  let service: PrismaService
  const query = vi.spyOn(Pool.prototype, 'query')

  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@pgbouncer:5432/postgres?schema=public&pgbouncer=true'
    service = new PrismaService()
  })

  afterEach(() => {
    delete process.env.DATABASE_URL
    query.mockReset()
  })

  it('connects when the module starts, and closes its connections when it stops', async () => {
    const end = vi.spyOn(Pool.prototype, 'end')
    query.mockResolvedValue({ rows: [] } as never)

    await service.onModuleInit()
    expect(query).toHaveBeenCalledWith('SELECT 1')
    expect(end).not.toHaveBeenCalled()

    await service.onModuleDestroy()
    expect(end).toHaveBeenCalledTimes(1)
  })

  it('does not start without the database', async () => {
    query.mockRejectedValue(new Error('down') as never)

    await expect(service.onModuleInit()).rejects.toThrow('down')
  })

  it('is healthy when the database answers', async () => {
    query.mockResolvedValue({ rows: [] } as never)

    await expect(service.isHealthy()).resolves.toBe(true)
  })

  it('is unhealthy when the database fails', async () => {
    query.mockRejectedValue(new Error('down') as never)

    await expect(service.isHealthy()).resolves.toBe(false)
  })
})
