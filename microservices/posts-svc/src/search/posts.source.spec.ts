import { describe, expect, it, vi } from 'vitest'

import { PrismaService } from '../prisma/prisma.service'
import { postsSource } from './posts.source'

describe('postsSource', () => {
  const prisma = { post: { findMany: vi.fn().mockResolvedValue([]) } }
  const source = postsSource(prisma as unknown as PrismaService)
  const createdAt = new Date('2026-12-17T10:00:00Z')
  const post = { id: 'p', title: 'Hello', body: 'Words', published: true, author: 'u', createdAt, updatedAt: createdAt, version: 0 }

  it('reads the posts from the database', async () => {
    await source.load(['a', 'b'])

    expect(source.table).toBe('posts')
    expect(prisma.post.findMany).toHaveBeenCalledWith({ where: { id: { in: ['a', 'b'] } } })
  })

  it('keeps a published post for everyone, owned by its author', () => {
    expect(source.document(post)).toEqual({ type: 'RECORD_TYPE_POST', id: 'p', author: 'u', createdAt: '2026-12-17T10:00:00.000Z', draft: false, owner: 'u', title: 'Hello', body: 'Words' })
  })

  it('makes a post that is not published a draft, which only its author finds', () => {
    expect(source.document({ ...post, published: false })).toMatchObject({ draft: true, owner: 'u' })
    expect(source.document({ ...post, published: null, body: null, author: null })).toMatchObject({ draft: true, owner: undefined, author: undefined, body: undefined })
  })
})
