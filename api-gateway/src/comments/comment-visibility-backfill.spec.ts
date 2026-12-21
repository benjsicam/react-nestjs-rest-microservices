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
      { id: 'c5', post: 'published', postDraft: false, postAuthor: 'bob' },
      { id: 'c6', postAuthor: null }
    )

    await backfill.attempt()

    expect(comments.rows).toEqual([
      { id: 'c1', post: 'draft', postDraft: true, postAuthor: 'alice' },
      { id: 'c2', post: 'draft', postDraft: true, postAuthor: 'alice' },
      { id: 'c3', post: 'published', postDraft: false, postAuthor: 'bob' },
      { id: 'c5', post: 'published', postDraft: false, postAuthor: 'bob' },
      { id: 'c6', postAuthor: null }
    ])
    expect(comments.calls[0]).toEqual({
      method: 'findMany',
      args: [{ where: JSON.stringify({ postAuthor: null }), orderBy: JSON.stringify([{ id: 'asc' }]), select: ['id', 'post'], take: BACKFILL_PAGE_SIZE }]
    })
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

  it('goes through every page by id, past comments that stay without their post author', async () => {
    const { posts, comments, backfill } = setup()

    // A first page of comments that stay without their post author, then the comments of other posts
    for (let i = 0; i < BACKFILL_PAGE_SIZE; i++) comments.rows.push({ id: `c0-${String(i).padStart(3, '0')}`, post: 'p0', postAuthor: null })

    for (let i = 1; i <= 5; i++) comments.rows.push({ id: `cp${i}`, post: `p${i}`, postAuthor: null })

    for (let i = 0; i <= 5; i++) posts.rows.push({ id: `p${i}`, author: 'alice', published: true })

    // A comments service that does not record the author of this post's comments, as one that never should
    vi.spyOn(comments, 'setPostVisibility').mockImplementation(({ post, draft, author }) => {
      const taken = comments.rows.filter((row) => row.post === post && post !== 'p0')

      taken.forEach((row) => Object.assign(row, { postDraft: draft, postAuthor: author }))

      return of({ count: taken.length })
    })

    await expect(backfill.run()).resolves.toBe(6)
    expect(comments.calls.filter(({ method }) => method === 'findMany').map(({ args: [{ where }] }) => JSON.parse(where))).toEqual([{ postAuthor: null }, { postAuthor: null, id: { gt: 'c0-099' } }])
    expect(comments.rows.filter((row) => row.postAuthor === null).map((row) => row.post)).toEqual(Array(BACKFILL_PAGE_SIZE).fill('p0'))
  })

  it.each([true, false])('writes again when the post changes between its read and the write (published at first: %s)', async (published) => {
    const { posts, comments, backfill } = setup()

    posts.rows.push({ id: 'p1', author: 'alice', published })
    comments.rows.push({ id: 'c1', post: 'p1', postAuthor: null })

    const findUnique = posts.findUnique.bind(posts)
    const read = vi.spyOn(posts, 'findUnique').mockImplementationOnce((args) => {
      const before = findUnique(args)

      // A publish or unpublish that runs meanwhile: it changes the post, then the visibility of its comments
      posts.rows[0].published = !published
      Object.assign(comments.rows[0], { postDraft: published, postAuthor: 'alice' })

      return before
    })

    await backfill.run()

    expect(comments.rows[0]).toMatchObject({ postDraft: published, postAuthor: 'alice' })
    // Read, read again after the write that it undid, and once more after writing again
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('stops sending requests once the gateway stops', async () => {
    const { posts, comments, backfill } = setup()

    posts.rows.push({ id: 'p1', author: 'alice', published: true }, { id: 'p2', author: 'alice', published: true })
    comments.rows.push({ id: 'c1', post: 'p1', postAuthor: null }, { id: 'c2', post: 'p2', postAuthor: null })

    vi.spyOn(comments, 'setPostVisibility').mockImplementationOnce(() => {
      backfill.onApplicationShutdown()

      return of({ count: 0 })
    })

    await backfill.run()

    expect(posts.calls.map(({ args: [{ id }] }) => id)).toEqual(['p1', 'p1'])
  })

  it('leaves a post that fails for the next attempt, and brings the others in line', async () => {
    const { posts, comments, log, backfill } = setup()

    posts.rows.push({ id: 'p1', author: 'alice', published: true }, { id: 'p2', author: 'bob', published: true })
    comments.rows.push({ id: 'c1', post: 'p1', postAuthor: null }, { id: 'c2', post: 'p2', postAuthor: null })

    const setPostVisibility = comments.setPostVisibility.bind(comments)

    vi.spyOn(comments, 'setPostVisibility').mockImplementation((args) => (args.post === 'p1' ? throwError(() => Object.assign(new Error('3 INVALID_ARGUMENT'), { code: 3 })) : setPostVisibility(args)))

    await expect(backfill.run()).rejects.toThrow('Posts left to bring their comments in line with: 1')
    expect(comments.rows).toEqual([
      { id: 'c1', post: 'p1', postAuthor: null },
      { id: 'c2', post: 'p2', postDraft: false, postAuthor: 'bob' }
    ])
    expect(log.warn).toHaveBeenCalledWith({ err: expect.objectContaining({ code: 3 }), post: 'p1' }, 'Failed to bring the comments of a post in line with it; trying again later')
  })

  it('leaves the comments of a post without an author as they are', async () => {
    const { posts, comments, log, backfill } = setup()

    posts.rows.push({ id: 'draft' }, { id: 'published', published: true })
    comments.rows.push({ id: 'c1', post: 'draft', postAuthor: null }, { id: 'c2', post: 'published', postAuthor: null })

    await expect(backfill.run()).resolves.toBe(2)
    expect(comments.rows).toEqual([
      { id: 'c1', post: 'draft', postAuthor: null },
      { id: 'c2', post: 'published', postAuthor: null }
    ])
    expect(log.warn).toHaveBeenCalledExactlyOnceWith({ post: 'draft' }, 'A draft without an author: its older comments are left as they are')
  })

  it('stops at once while a service is down', async () => {
    const { posts, comments, backfill } = setup()

    comments.rows.push({ id: 'c1', post: 'p1', postAuthor: null }, { id: 'c2', post: 'p2', postAuthor: null })

    const findUnique = vi.spyOn(posts, 'findUnique').mockReturnValue(throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14 })))

    await expect(backfill.run()).rejects.toMatchObject({ code: 14 })
    expect(findUnique).toHaveBeenCalledTimes(1)
  })

  // When the post cannot be read back after a write, the write may have undone a publish or unpublish that ran
  // meanwhile, and the comments no longer lack their post author: the next attempt must read that post back all the same.
  it('reads back at the next attempt a post that it could not read back after writing', async () => {
    vi.useFakeTimers()

    const { posts, comments, backfill } = setup()

    posts.rows.push({ id: 'p1', author: 'alice', published: true })
    comments.rows.push({ id: 'c1', post: 'p1', postAuthor: null })

    const findUnique = posts.findUnique.bind(posts)
    const read = vi
      .spyOn(posts, 'findUnique')
      .mockImplementationOnce((args) => {
        const before = findUnique(args)

        // An unpublish that runs meanwhile: it changes the post, then hides its comments
        posts.rows[0].published = false
        Object.assign(comments.rows[0], { postDraft: true, postAuthor: 'alice' })

        return before
      })
      // The read after the backfill's write, which shows them again, fails
      .mockReturnValueOnce(throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14 })))

    await backfill.attempt()
    await vi.advanceTimersByTimeAsync(BACKFILL_RETRY_MS)

    expect(comments.rows[0]).toMatchObject({ postDraft: true, postAuthor: 'alice' })
    // Read, the read back that failed, then read, write and read back
    expect(read).toHaveBeenCalledTimes(4)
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

    // The failure, then the read and the read again after writing
    expect(findUnique).toHaveBeenCalledTimes(3)
    expect(comments.rows[0]).toMatchObject({ postDraft: false, postAuthor: 'alice' })

    findUnique.mockReturnValue(throwError(() => new Error('down')))
    comments.rows.push({ id: 'c2', post: 'p1', postAuthor: null })

    await backfill.attempt()
    backfill.onApplicationShutdown()
    await vi.advanceTimersByTimeAsync(BACKFILL_RETRY_MS * 2)

    expect(findUnique).toHaveBeenCalledTimes(4)
  })

  it('counts the posts of every attempt', async () => {
    vi.useFakeTimers()

    const { posts, comments, log, backfill } = setup()

    posts.rows.push({ id: 'p1', author: 'alice', published: true }, { id: 'p2', author: 'alice', published: true })
    comments.rows.push({ id: 'c1', post: 'p1', postAuthor: null }, { id: 'c2', post: 'p2', postAuthor: null })

    const findUnique = posts.findUnique.bind(posts)
    let failed = false

    vi.spyOn(posts, 'findUnique').mockImplementation(({ id }) => {
      if (id !== 'p2' || failed) return findUnique({ id })

      failed = true

      return throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14 }))
    })

    await backfill.attempt()
    await vi.advanceTimersByTimeAsync(BACKFILL_RETRY_MS)

    expect(log.info).toHaveBeenCalledWith({ posts: 2 }, 'Brought older comments in line with their posts')
  })

  it('starts in the background once the gateway is up', () => {
    const { backfill } = setup()
    const attempt = vi.spyOn(backfill, 'attempt').mockResolvedValue()

    backfill.onApplicationBootstrap()

    expect(attempt).toHaveBeenCalled()
  })
})
