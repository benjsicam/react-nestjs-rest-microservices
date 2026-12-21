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
      const posts = await this.run()

      if (posts > 0) this.logger.info({ posts }, 'Brought older comments in line with their posts')
    } catch (error) {
      if (this.stopped) return

      this.logger.warn({ err: error }, 'Failed to bring older comments in line with their posts; trying again later')
      this.retry = setTimeout(() => void this.attempt(), BACKFILL_RETRY_MS)
      this.retry.unref()
    }
  }

  /** Brings every comment without a postAuthor in line with its post; how many posts it took. */
  async run(): Promise<number> {
    const done = new Set<string>()

    for (;;) {
      const { edges = [] } = await lastValueFrom(this.commentsService.findMany({ where: JSON.stringify({ postAuthor: null }), select: ['id', 'post'], take: BACKFILL_PAGE_SIZE }))
      const posts = [...new Set(edges.map(({ node }) => node.post))].filter((post) => !done.has(post))

      if (posts.length === 0) {
        // Comments that a post done already did not take: never expected, and looked at again at the next start
        if (edges.length > 0) this.logger.warn({ comments: edges.map(({ node }) => node.id) }, 'Comments stay without their post author')

        return done.size
      }

      for (const post of posts) {
        done.add(post)
        await this.bringInLine(post)
      }
    }
  }

  /** Records on every comment of a post whether it is a draft and who wrote it, or deletes them if it is gone. */
  private async bringInLine(id: string): Promise<void> {
    let post

    try {
      post = await lastValueFrom(this.postsService.findUnique({ id }))
    } catch (error) {
      if (!isNotFound(error)) throw error

      // Left by a post deleted before deleting a post took its comments with it
      await lastValueFrom(this.commentsService.deleteMany({ where: JSON.stringify({ post: id }) }))

      return
    }

    await lastValueFrom(this.commentsService.setPostVisibility({ post: id, draft: !post.published, author: post.author }))
  }
}
