import { status } from '@grpc/grpc-js'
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

/** The answers of a service that is down or does not answer in time: every other post would fail the same way. */
const OUTAGE = new Set<number>([status.UNAVAILABLE, status.DEADLINE_EXCEEDED])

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

  /**
   * The posts whose comments it wrote, or tried to, without reading the post back after: the write may be undoing a
   * publish or unpublish, and their comments no longer lack their post author, so that the next attempt would not find
   * them by that.
   */
  private readonly unsure = new Set<string>()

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
      await this.run()

      if (this.done.size > 0 && !this.stopped) this.logger.info({ posts: this.done.size }, 'Brought older comments in line with their posts')
    } catch (error) {
      if (this.stopped) return

      this.logger.warn({ err: error }, 'Failed to bring older comments in line with their posts; trying again later')
      this.retry = setTimeout(() => void this.attempt(), BACKFILL_RETRY_MS)
      this.retry.unref()
    }
  }

  /**
   * One attempt, until the gateway stops: the posts it left unsure, then every comment without its post author; how
   * many posts every attempt took. A post that fails is left for the next attempt, so that one whose comments cannot
   * be written does not hold up the others; while a service is down, it stops at once, as every other post would fail
   * the same way.
   *
   * It goes through those comments by id, each page after the last id of the one before: a cursor would not do, as the
   * comments of a page leave the filter once they are brought in line (a cursor whose record is gone gives an empty
   * page), and reading the first page again would never get past comments that stay without their post author.
   */
  async run(): Promise<number> {
    let failed = 0

    const bring = async (post: string): Promise<void> => {
      try {
        await this.bringInLine(post)
        this.done.add(post)
      } catch (error) {
        if (this.stopped || OUTAGE.has((error as { code?: number }).code ?? -1)) throw error

        this.logger.warn({ err: error, post }, 'Failed to bring the comments of a post in line with it; trying again later')
        failed++
      }
    }

    for (const post of [...this.unsure]) {
      if (this.stopped) return this.done.size

      await bring(post)
    }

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

        await bring(post)
      }

      if (edges.length < BACKFILL_PAGE_SIZE) break

      last = edges[edges.length - 1].node.id
    }

    if (failed > 0) throw new Error(`Posts left to bring their comments in line with: ${failed}`)

    return this.done.size
  }

  /**
   * Records on every comment of a post whether it is a draft and who wrote it, or deletes them if the post is gone. It
   * reads the post again after each write, and writes again until what it wrote is what the post still is: a publish
   * or unpublish between its read and its write would otherwise be undone by the write, the comments of a draft shown
   * to everyone. Each one writes the comments' visibility after changing the post, so that a write of the backfill that
   * comes later reads the post as it is. Until that read, the post is unsure.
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
        this.unsure.delete(id)

        return
      }

      const visibility = { draft: !post.published, author: post.author }

      if (!visibility.author) {
        // A post without an author (the column allows it, though the gateway never writes one) leaves no one to record,
        // and the comments service refuses an empty author: its comments stay as they are, shown to everyone
        if (visibility.draft) this.logger.warn({ post: id }, 'A draft without an author: its older comments are left as they are')

        this.unsure.delete(id)

        return
      }

      if (written?.draft === visibility.draft && written.author === visibility.author) {
        this.unsure.delete(id)

        return
      }

      this.unsure.add(id)
      await lastValueFrom(this.commentsService.setPostVisibility({ post: id, ...visibility }))
      written = visibility
    }
  }
}
