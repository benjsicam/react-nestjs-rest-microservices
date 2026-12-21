import { afterEach, describe, expect, it, vi } from 'vitest'
import { of, throwError } from 'rxjs'

import { FakeService, fakeClient } from '../testing/fake-backend'
import { BACKFILL_PAGE_SIZE, BACKFILL_RETRY_MS, CommentVisibilityBackfill } from './comment-visibility-backfill'

const logger = () => ({ setContext: vi.fn(), info: vi.fn(), warn: vi.fn() })

const setup = () => {
  const posts = new FakeService()
  const comments = new FakeService()
  const log = logger()
  const backfill = new CommentVisibilityBackfill(fakeClient(comments) as never, fakeClient(posts) as never, log as never)

  backfill.onModuleInit()

  return { posts, comments, log, backfill }
}

describe('CommentVisibilityBackfill', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('records on older comments whether their post is a draft and who wrote it, and deletes those of a deleted post', async () => {
    const { posts, comments, log, backfill } = setup()

    posts.rows.push({ id: 'draft', author: 'alice' }, { id: 'published', author: 'bob', published: true })
    comments.rows.push(
      { id: 'c1', post: 'draft', postAuthor: null },
      { id: 'c2', post: 'draft', postAuthor: null },
      { id: 'c3', post: 'published', postAuthor: null },
      { id: 'c4', post: 'gone', postAuthor: null },
      { id: 'c5', post: 'published', postDraft: false, postAuthor: 'bob' }
    )

    await backfill.attempt()

    expect(comments.rows).toEqual([
      { id: 'c1', post: 'draft', postDraft: true, postAuthor: 'alice' },
      { id: 'c2', post: 'draft', postDraft: true, postAuthor: 'alice' },
      { id: 'c3', post: 'published', postDraft: false, postAuthor: 'bob' },
      { id: 'c5', post: 'published', postDraft: false, postAuthor: 'bob' }
    ])
    expect(comments.calls[0]).toEqual({ method: 'findMany', args: [{ where: JSON.stringify({ postAuthor: null }), select: ['id', 'post'], take: BACKFILL_PAGE_SIZE }] })
    expect(log.info).toHaveBeenCalledWith({ posts: 3 }, 'Brought older comments in line with their posts')
  })

  it('does nothing more than one query once every comment has its post author', async () => {
    const { posts, comments, log, backfill } = setup()

    comments.rows.push({ id: 'c1', post: 'p1', postDraft: false, postAuthor: 'bob' })

    await expect(backfill.run()).resolves.toBe(0)
    expect(comments.calls.map(({ method }) => method)).toEqual(['findMany'])
    expect(posts.calls).toEqual([])
    expect(log.info).not.toHaveBeenCalled()
  })

  it('goes through every page, and stops on comments that a post already done did not take', async () => {
    const { posts, comments, log, backfill } = setup()

    for (let i = 0; i < BACKFILL_PAGE_SIZE + 5; i++) {
      posts.rows.push({ id: `p${i}`, author: 'alice', published: true })
      comments.rows.push({ id: `c${i}`, post: `p${i}`, postAuthor: null })
    }

    // A comments service that does not record the author of this post's comments, as one that never should
    vi.spyOn(comments, 'setPostVisibility').mockImplementation(({ post, draft, author }) => {
      const taken = comments.rows.filter((row) => row.post === post && post !== 'p0')

      taken.forEach((row) => Object.assign(row, { postDraft: draft, postAuthor: author }))

      return of({ count: taken.length })
    })

    await expect(backfill.run()).resolves.toBe(BACKFILL_PAGE_SIZE + 5)
    expect(comments.rows.filter((row) => row.postAuthor === null).map((row) => row.id)).toEqual(['c0'])
    expect(log.warn).toHaveBeenCalledWith({ comments: ['c0'] }, 'Comments stay without their post author')
  })

  it('tries again later when a service fails, until the gateway stops', async () => {
    vi.useFakeTimers()

    const { posts, comments, log, backfill } = setup()

    comments.rows.push({ id: 'c1', post: 'p1', postAuthor: null })
    posts.rows.push({ id: 'p1', author: 'alice', published: true })

    const findUnique = vi.spyOn(posts, 'findUnique').mockReturnValueOnce(throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14 })))

    await backfill.attempt()

    expect(log.warn).toHaveBeenCalledWith({ err: expect.objectContaining({ code: 14 }) }, 'Failed to bring older comments in line with their posts; trying again later')
    expect(comments.rows[0].postAuthor).toBeNull()

    await vi.advanceTimersByTimeAsync(BACKFILL_RETRY_MS)

    expect(findUnique).toHaveBeenCalledTimes(2)
    expect(comments.rows[0]).toMatchObject({ postDraft: false, postAuthor: 'alice' })

    findUnique.mockReturnValue(throwError(() => new Error('down')))
    comments.rows.push({ id: 'c2', post: 'p1', postAuthor: null })

    await backfill.attempt()
    backfill.onApplicationShutdown()
    await vi.advanceTimersByTimeAsync(BACKFILL_RETRY_MS * 2)

    expect(findUnique).toHaveBeenCalledTimes(3)
  })

  it('starts in the background once the gateway is up', () => {
    const { backfill } = setup()
    const attempt = vi.spyOn(backfill, 'attempt').mockResolvedValue()

    backfill.onApplicationBootstrap()

    expect(attempt).toHaveBeenCalled()
  })
})
