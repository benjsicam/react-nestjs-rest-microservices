import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

import { ClientGrpcProxy } from '@nestjs/microservices'
import { of } from 'rxjs'

import { currentRequestId, requestContext } from '../logging/request-context'
import { findByIds, findExisting, MAX_IDS_PER_CALL, RecordExpander } from './record-expander'
import { PostExpand } from '../posts/post.inputs'
import { CommentExpand } from '../comments/comment.inputs'

const pageOf = (...nodes: { id: string }[]) => ({ edges: nodes.map((node) => ({ node, cursor: node.id })), pageInfo: {} })

const record = { createdAt: 'then', updatedAt: 'now', version: 0 }

describe('RecordExpander', () => {
  let users: { findMany: Mock }
  let posts: { findMany: Mock }
  let expander: RecordExpander

  const client = (service: unknown) => ({ getService: () => service }) as unknown as ClientGrpcProxy

  beforeEach(() => {
    // Answers with the records whose ids were asked for, as the services do, in their own order
    const byIds = (fields: Record<string, unknown>) =>
      vi.fn(({ where }) =>
        of(
          pageOf(
            ...JSON.parse(where)
              .id.in.filter((id: string) => id !== 'missing')
              .reverse()
              .map((id: string) => ({ id, ...fields, ...record }))
          )
        )
      )

    users = { findMany: byIds({ name: 'Someone', email: 'someone@example.com' }) }
    posts = { findMany: byIds({ title: 'A post', body: 'Body', published: true, author: 'u1' }) }
    expander = new RecordExpander(client(users), client(posts))
    expander.onModuleInit()
  })

  describe('findByIds', () => {
    it('looks up each id once, with one findMany', async () => {
      const found = await findByIds(users, ['a', 'b', 'a', 'c'])

      expect([...found.keys()].sort()).toEqual(['a', 'b', 'c'])
      expect(users.findMany).toHaveBeenCalledTimes(1)
      expect(users.findMany).toHaveBeenCalledWith({ where: JSON.stringify({ id: { in: ['a', 'b', 'c'] } }), take: 3 })
    })

    it('fails with NOT_FOUND when a record does not exist', async () => {
      await expect(findByIds(posts, ['a', 'missing'])).rejects.toMatchObject({ message: 'Record not found.', code: 'NOT_FOUND' })
    })

    it('leaves out the records that do not exist, with findExisting', async () => {
      const found = await findExisting(posts, ['a', 'missing'])

      expect([...found.keys()]).toEqual(['a'])
    })

    it(`looks up at most ${MAX_IDS_PER_CALL} ids per call`, async () => {
      const ids = Array.from({ length: MAX_IDS_PER_CALL + 1 }, (_, index) => `user-${index}`)

      await findByIds(users, ids)

      expect(users.findMany.mock.calls.map(([{ take }]) => take)).toEqual([MAX_IDS_PER_CALL, 1])
    })

    it('makes no call for no ids', async () => {
      await expect(findByIds(users, [])).resolves.toEqual(new Map())
      expect(users.findMany).not.toHaveBeenCalled()
    })

    it('calls the service with the id of the request', async () => {
      const seen: (string | undefined)[] = []

      users.findMany.mockImplementation(({ where }) => {
        seen.push(currentRequestId())

        return of(pageOf(...JSON.parse(where).id.in.map((id: string) => ({ id }))))
      })

      await requestContext.run({ requestId: 'request-1' }, () => findByIds(users, ['a']))

      expect(seen).toEqual(['request-1'])
    })
  })

  describe('expand', () => {
    const post = { id: 'p1', title: 'Hello', body: 'World', published: true, author: 'u1', ...record }
    const comment = { id: 'c1', text: 'Nice', author: 'u2', post: 'p1', ...record }

    it('answers posts with their author ids only, without expand', async () => {
      await expect(expander.posts([post])).resolves.toEqual([{ id: 'p1', title: 'Hello', body: 'World', published: true, authorId: 'u1', ...record }])
      expect(users.findMany).not.toHaveBeenCalled()
    })

    it('embeds the authors of posts, without their emails', async () => {
      const [expanded] = await expander.posts([post], [PostExpand.author])

      expect(expanded.author).toEqual({ id: 'u1', name: 'Someone', age: null, ...record })
    })

    it('embeds the authors and posts of comments, with one call per relation', async () => {
      const expanded = await expander.comments([comment, { ...comment, id: 'c2', author: 'u3' }], [CommentExpand.author, CommentExpand.post])

      expect(expanded.map(({ authorId, author, postId, post }) => [authorId, author.id, postId, post.id, post.authorId])).toEqual([
        ['u2', 'u2', 'p1', 'p1', 'u1'],
        ['u3', 'u3', 'p1', 'p1', 'u1']
      ])
      expect(users.findMany).toHaveBeenCalledTimes(1)
      expect(posts.findMany).toHaveBeenCalledTimes(1)
    })

    it('answers comments with their ids only, without expand', async () => {
      await expect(expander.comments([comment])).resolves.toEqual([{ id: 'c1', text: 'Nice', authorId: 'u2', postId: 'p1', ...record }])
    })
  })
})
