import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { ClientGrpcProxy } from '@nestjs/microservices'
import { PinoLogger } from 'nestjs-pino'
import { lastValueFrom } from 'rxjs'

import { isNotFound } from '../http/errors'
import { IPostsService } from '../posts/posts.interface'
import { POSTS_SERVICE, POSTS_SERVICE_CLIENT } from '../posts/posts.constants'
import { ICommentsService } from './comments.interface'
import { COMMENTS_SERVICE, COMMENTS_SERVICE_CLIENT } from './comments.constants'

/** How many comments are looked at in each round. */
export const BACKFILL_PAGE_SIZE = 100

/** How long to wait before trying again when a service does not answer, as while the stack starts. */
export const BACKFILL_RETRY_MS = 30_000

/**
 * Brings the comments written before comments carried their post's visibility (the migration post_visibility of
 * comments-svc) in line with their posts. Until then each counts as on a published post, so that the comments of a
 * draft would show to everyone, and deleting the post's author would leave them behind. The migration cannot do it,
 * as posts and comments live in separate databases. Such a comment has no postAuthor: every comment since gets its
 * post's. It runs in the background each time the gateway starts, and after the first time finds nothing to do in
 * one query; every replica may run it at once, as each step can run again.
 */
@Injectable()
export class CommentVisibilityBackfill implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private commentsService: ICommentsService

  private postsService: IPostsService

  private retry?: NodeJS.Timeout

  private stopped = false

  /** The posts brought in line by every attempt: those of an attempt that failed are done, and not looked at again. */
  private readonly done = new Set<string>()

  constructor(
    @Inject(COMMENTS_SERVICE_CLIENT)
    private readonly commentsServiceClient: ClientGrpcProxy,

    @Inject(POSTS_SERVICE_CLIENT)
    private readonly postsServiceClient: ClientGrpcProxy,

    private readonly logger: PinoLogger
  ) {
    logger.setContext(CommentVisibilityBackfill.name)
  }

  onModuleInit(): void {
    this.commentsService = this.commentsServiceClient.getService<ICommentsService>(COMMENTS_SERVICE)
    this.postsService = this.postsServiceClient.getService<IPostsService>(POSTS_SERVICE)
  }

  /** Starts in the background: the gateway answers meanwhile. */
  onApplicationBootstrap(): void {
    void this.attempt()
  }

  onApplicationShutdown(): void {
    this.stopped = true
    clearTimeout(this.retry)
  }

  /** Runs, and again later if a service fails, until it is done or the gateway stops. */
  async attempt(): Promise<void> {
    try {
      await this.run(this.done)

      if (this.done.size > 0 && !this.stopped) this.logger.info({ posts: this.done.size }, 'Brought older comments in line with their posts')
    } catch (error) {
      if (this.stopped) return

      this.logger.warn({ err: error }, 'Failed to bring older comments in line with their posts; trying again later')
      this.retry = setTimeout(() => void this.attempt(), BACKFILL_RETRY_MS)
      this.retry.unref()
    }
  }

  /**
   * Brings every comment without a postAuthor in line with its post, until the gateway stops; how many posts it took.
   * It goes through those comments by id, each page after the last id of the one before: a cursor would not do, as the
   * comments of a page leave the filter once they are brought in line (a cursor whose record is gone gives an empty
   * page), and reading the first page again would never get past comments that stay without their post author.
   */
  async run(done = new Set<string>()): Promise<number> {
    let last: string | undefined

    while (!this.stopped) {
      const where = { postAuthor: null, ...(last === undefined ? {} : { id: { gt: last } }) }
      const { edges = [] } = await lastValueFrom(
        this.commentsService.findMany({ where: JSON.stringify(where), orderBy: JSON.stringify([{ id: 'asc' }]), select: ['id', 'post'], take: BACKFILL_PAGE_SIZE })
      )
      // A comment on no post (the column allows it, though the gateway never writes one) has no post to follow
      const posts = [...new Set(edges.map(({ node }) => node.post))].filter((post): post is string => !!post)

      for (const post of posts) {
        if (this.stopped) break

        await this.bringInLine(post)
        done.add(post)
      }

      if (edges.length < BACKFILL_PAGE_SIZE) break

      last = edges[edges.length - 1].node.id
    }

    return done.size
  }

  /**
   * Records on every comment of a post whether it is a draft and who wrote it, or deletes them if the post is gone. It
   * reads the post again after each write, and writes again until what it wrote is what the post still is: a publish
   * or unpublish between its read and its write would otherwise be undone by the write, the comments of a draft shown
   * to everyone. Each one writes the comments' visibility after changing the post, so that a write of the backfill that
   * comes later reads the post as it is.
   */
  private async bringInLine(id: string): Promise<void> {
    let written: { draft: boolean; author: string } | undefined

    for (;;) {
      let post

      try {
        post = await lastValueFrom(this.postsService.findUnique({ id }))
      } catch (error) {
        if (!isNotFound(error)) throw error

        // Left by a post deleted before deleting a post took its comments with it
        await lastValueFrom(this.commentsService.deleteMany({ where: JSON.stringify({ post: id }) }))

        return
      }

      const visibility = { draft: !post.published, author: post.author }

      if (written?.draft === visibility.draft && written.author === visibility.author) return

      await lastValueFrom(this.commentsService.setPostVisibility({ post: id, ...visibility }))
      written = visibility
    }
  }
}
