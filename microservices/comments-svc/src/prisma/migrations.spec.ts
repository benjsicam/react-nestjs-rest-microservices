import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createPostgresControlClient } from '@prisma/orm-postgres/control'

import contractJson from './contract.json'
import { migrate } from './migrations'

vi.mock('@prisma/orm-postgres/control', () => ({ createPostgresControlClient: vi.fn() }))

describe('migrate', () => {
  const client = { migrate: vi.fn(), close: vi.fn() }

  beforeEach(() => {
    process.env.DIRECT_DATABASE_URL = 'postgresql://u:p@db:5432/d?schema=public'
    vi.mocked(createPostgresControlClient).mockReturnValue(client as never)
  })

  afterEach(() => {
    delete process.env.DIRECT_DATABASE_URL
    vi.clearAllMocks()
  })

  it('applies the migrations over a direct connection, and says what it did', async () => {
    client.migrate.mockResolvedValue({ ok: true, value: { summary: 'Applied 1 migration(s)' } })

    await expect(migrate('/migrations')).resolves.toBe('Applied 1 migration(s)')
    expect(createPostgresControlClient).toHaveBeenCalledWith({ connection: 'postgresql://u:p@db:5432/d' })
    expect(client.migrate).toHaveBeenCalledWith(expect.objectContaining({ contract: contractJson, migrationsDir: '/migrations' }))
    expect(client.close).toHaveBeenCalled()
  })

  it('fails with the failure of the migration, and closes the connection', async () => {
    const failure = new Error('A step failed')
    client.migrate.mockResolvedValue({ ok: false, failure })

    await expect(migrate('/migrations')).rejects.toBe(failure)
    expect(client.close).toHaveBeenCalled()
  })
})
