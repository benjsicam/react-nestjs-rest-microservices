import { Inject, Injectable, OnModuleInit } from '@nestjs/common'
import { ClientGrpcProxy } from '@nestjs/microservices'
import { lastValueFrom, Observable } from 'rxjs'

import { IConnection, IQuery } from '../commons/commons.interface'
import { MAX_PAGE_SIZE } from '../commons/commons.constants'
import { Comment, CommentRecord, toComment } from '../comments/comment.model'
import { CommentExpand } from '../comments/comment.inputs'
import { notFoundError } from '../http/errors'
import { Post, PostRecord, toPost } from '../posts/post.model'
import { PostExpand } from '../posts/post.inputs'
import { IPostsService } from '../posts/posts.interface'
import { toPublicUser, User } from '../users/user.model'
import { IUsersService } from '../users/users.interface'
import { USERS_SERVICE_CLIENT, USERS_SERVICE } from '../users/users.constants'
import { POSTS_SERVICE_CLIENT, POSTS_SERVICE } from '../posts/posts.constants'

/** The most ids one call to a microservice looks up: a page of a list is at most MAX_PAGE_SIZE records long. */
export const MAX_IDS_PER_CALL = MAX_PAGE_SIZE

interface IFindManyService<T> {
  findMany(query: IQuery): Observable<IConnection<T>>
}

/**
 * Looks up the records with these ids that exist, each id once, with one findMany call (`id in [...]`) per
 * MAX_IDS_PER_CALL ids. An id whose record does not exist is left out of the map.
 */
export const findExisting = async <T extends { id: string }>(service: IFindManyService<T>, ids: string[]): Promise<Map<string, T>> => {
  const unique = [...new Set(ids)]
  const found = new Map<string, T>()

  for (let start = 0; start < unique.length; start += MAX_IDS_PER_CALL) {
    const batch = unique.slice(start, start + MAX_IDS_PER_CALL)
    const { edges } = await lastValueFrom(service.findMany({ where: JSON.stringify({ id: { in: batch } }), take: batch.length }))

    edges.forEach(({ node }) => found.set(node.id, node))
  }

  return found
}

/** As findExisting, but fails with NOT_FOUND, as findUnique would, if any of the records does not exist. */
export const findByIds = async <T extends { id: string }>(service: IFindManyService<T>, ids: string[]): Promise<Map<string, T>> => {
  const found = await findExisting(service, ids)

  if (ids.some((id) => !found.has(id))) throw notFoundError()

  return found
}

/**
 * Embeds the related records that a request asks for (`expand`) in the records it answers with. The related records of
 * a whole page are looked up together: the authors of a page of 100 posts take one call to the users service, not one
 * per post (the N+1 problem). Nothing is kept between calls, so a record is never served as it was before a change.
 */
@Injectable()
export class RecordExpander implements OnModuleInit {
  constructor(
    @Inject(USERS_SERVICE_CLIENT)
    private readonly usersServiceClient: ClientGrpcProxy,

    @Inject(POSTS_SERVICE_CLIENT)
    private readonly postsServiceClient: ClientGrpcProxy
  ) {}

  private usersService: IUsersService

  private postsService: IPostsService

  onModuleInit(): void {
    this.usersService = this.usersServiceClient.getService<IUsersService>(USERS_SERVICE)
    this.postsService = this.postsServiceClient.getService<IPostsService>(POSTS_SERVICE)
  }

  /** Looks up the records of one relation, or none when it is not expanded. */
  private related<T extends { id: string }>(service: IFindManyService<T>, expanded: boolean, ids: string[]): Promise<Map<string, T>> {
    return expanded ? findByIds(service, ids) : Promise.resolve(new Map())
  }

  /** Posts as the API answers them, with the related records of `expand`. */
  async posts(records: PostRecord[], expand: PostExpand[] = []): Promise<Post[]> {
    const withAuthor = expand.includes(PostExpand.author)
    const authors = await this.related<User>(
      this.usersService,
      withAuthor,
      records.map(({ author }) => author)
    )

    return records.map((record) => toPost(record, withAuthor ? { author: toPublicUser(authors.get(record.author)) } : {}))
  }

  /** Comments as the API answers them, with the related records of `expand`. */
  async comments(records: CommentRecord[], expand: CommentExpand[] = []): Promise<Comment[]> {
    const withAuthor = expand.includes(CommentExpand.author)
    const withPost = expand.includes(CommentExpand.post)
    const [authors, posts] = await Promise.all([
      this.related<User>(
        this.usersService,
        withAuthor,
        records.map(({ author }) => author)
      ),
      this.related<PostRecord>(
        this.postsService,
        withPost,
        records.map(({ post }) => post)
      )
    ])

    return records.map((record) =>
      toComment(record, {
        ...(withAuthor && { author: toPublicUser(authors.get(record.author)) }),
        ...(withPost && { post: toPost(posts.get(record.post)) })
      })
    )
  }
}
