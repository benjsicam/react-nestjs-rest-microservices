import { describe, expect, it, vi } from 'vitest'

import { PrismaService } from '../prisma/prisma.service'
import { usersSource } from './users.source'

describe('usersSource', () => {
  const prisma = { user: { findMany: vi.fn().mockResolvedValue([]) } }
  const source = usersSource(prisma as unknown as PrismaService)
  const createdAt = new Date('2026-12-17T10:00:00Z')

  it('reads only the name and creation time of the users from the database: never the email or the password', async () => {
    await source.load(['a', 'b'])

    expect(source.table).toBe('users')
    expect(prisma.user.findMany).toHaveBeenCalledWith({ where: { id: { in: ['a', 'b'] } }, select: { id: true, name: true, createdAt: true } })
  })

  it('keeps a user by name, for everyone', () => {
    expect(source.document({ id: 'u', name: 'Ada Lovelace', createdAt })).toEqual({ type: 'RECORD_TYPE_USER', id: 'u', createdAt: '2026-12-17T10:00:00.000Z', draft: false, name: 'Ada Lovelace' })
    expect(source.document({ id: 'u', name: null, createdAt })).toEqual({ type: 'RECORD_TYPE_USER', id: 'u', createdAt: '2026-12-17T10:00:00.000Z', draft: false, name: undefined })
  })
})
