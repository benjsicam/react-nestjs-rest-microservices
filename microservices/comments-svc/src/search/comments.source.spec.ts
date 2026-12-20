import { describe, expect, it, vi } from 'vitest'

import { PrismaService } from '../prisma/prisma.service'
import { commentsSource } from './comments.source'

describe('commentsSource', () => {
  const prisma = { comment: { findMany: vi.fn().mockResolvedValue([]) } }
  const source = commentsSource(prisma as unknown as PrismaService)
  const createdAt = new Date('2026-12-17T10:00:00Z')

  it('reads the comments from the database', async () => {
    await source.load(['a', 'b'])

    expect(source.table).toBe('comments')
    expect(prisma.comment.findMany).toHaveBeenCalledWith({ where: { id: { in: ['a', 'b'] } } })
  })

  it("makes a comment of a draft a draft too, which only the post's author finds", () => {
    const comment = { id: 'c', text: 'Nice', author: 'u', post: 'p', createdAt, updatedAt: createdAt, version: 0, postDraft: true, postAuthor: 'w' }

    expect(source.document(comment)).toEqual({ type: 'RECORD_TYPE_COMMENT', id: 'c', author: 'u', post: 'p', createdAt: '2026-12-17T10:00:00.000Z', draft: true, owner: 'w', text: 'Nice' })
    expect(source.document({ ...comment, text: null, author: null, post: null, postDraft: false, postAuthor: null })).toEqual({
      type: 'RECORD_TYPE_COMMENT',
      id: 'c',
      createdAt: '2026-12-17T10:00:00.000Z',
      draft: false,
      author: undefined,
      post: undefined,
      owner: undefined,
      text: undefined
    })
  })
})
