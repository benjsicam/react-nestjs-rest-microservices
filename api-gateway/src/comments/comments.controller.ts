import { applyDecorators, Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, OnModuleInit, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common'
import { ClientGrpcProxy } from '@nestjs/microservices'
import { ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger'
import { Metadata } from '@grpc/grpc-js'
import { FastifyReply, FastifyRequest } from 'fastify'
import { PinoLogger } from 'nestjs-pino'
import { catchError, concatMap, EMPTY, filter, from, lastValueFrom, map } from 'rxjs'

import { ICommentsService } from './comments.interface'
import { Comment, CommentRecord, CommentsPage } from './comment.model'
import { COMMENT_FIELD_NAMES, CommentCountQuery, CommentExpandQuery, CommentOrderByInput, CommentsQuery, CommentWhereInput, CreateCommentInput, UpdateCommentInput } from './comment.inputs'
import { JwtAuthGuard } from '../auth/jwt-auth.guard'
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard'
import { CurrentUser } from '../auth/user.decorator'
import { User } from '../users/user.model'

import { CountResponse } from '../commons/commons.dto'
import { toPage } from '../commons/commons.interface'
import { ApiJsonQuery } from '../commons/decorators'
import { EventBus } from '../commons/event-bus'
import { ApiErrors, ApiEventStream, ApiOptionallySignedIn, ApiSignedIn } from '../http/api-responses'
import { ERROR_MESSAGES, ifNotFound, notFoundError, userInputError } from '../http/errors'
import { EventStreams } from '../http/event-streams'
import { RecordExpander } from '../expand/record-expander'
import { requestContext } from '../logging/request-context'
import { QueryUtils } from '../utils/query.utils'
import { EVENT_BUS } from '../commons/commons.constants'
import { COMMENTS_SERVICE_CLIENT, COMMENTS_SERVICE, COMMENT_ADDED } from './comments.constants'
import { commentsVisibleTo, isCommentVisibleTo } from './comment-visibility'
import { IPostsService } from '../posts/posts.interface'
import { isVisibleTo, PostRecord } from '../posts/post.model'
import { POSTS_SERVICE, POSTS_SERVICE_CLIENT } from '../posts/posts.constants'
import { USER_METADATA_KEY } from '../grpc/client-options'

const WHERE_DESCRIPTION = 'A filter of the comments, as JSON, e.g. {"text":{"contains":"thanks"}}. Combined with q using AND.'
const ORDER_BY_DESCRIPTION = 'The order of the comments, as JSON, e.g. [{"createdAt":"asc"}]'

/** Documents the JSON parameters of the comment lists. */
const ApiCommentsQuery = (): MethodDecorator => applyDecorators(ApiJsonQuery('where', CommentWhereInput, WHERE_DESCRIPTION), ApiJsonQuery('orderBy', CommentOrderByInput, ORDER_BY_DESCRIPTION, true))

@ApiTags('comments')
@Controller()
export class CommentsController implements OnModuleInit {
  constructor(
    @Inject(COMMENTS_SERVICE_CLIENT)
    private readonly commentsServiceClient: ClientGrpcProxy,

    @Inject(POSTS_SERVICE_CLIENT)
    private readonly postsServiceClient: ClientGrpcProxy,

    @Inject(EVENT_BUS)
    private readonly eventBus: EventBus,

    private readonly expander: RecordExpander,

    private readonly queryUtils: QueryUtils,

    private readonly eventStreams: EventStreams,

    private readonly logger: PinoLogger
  ) {
    logger.setContext(CommentsController.name)
  }

  private commentsService: ICommentsService

  private postsService: IPostsService

  onModuleInit(): void {
    this.commentsService = this.commentsServiceClient.getService<ICommentsService>(COMMENTS_SERVICE)
    this.postsService = this.postsServiceClient.getService<IPostsService>(POSTS_SERVICE)
  }

  @Get('comments')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOptionallySignedIn()
  @ApiOperation({ summary: 'List comments', description: "A page of comments, searched by text with q. The comments on a draft only for the draft's author." })
  @ApiCommentsQuery()
  @ApiOkResponse({ type: CommentsPage })
  @ApiErrors(400)
  async getComments(@CurrentUser() viewer: User | undefined, @Query() query: CommentsQuery): Promise<CommentsPage> {
    return this.findComments(query, viewer)
  }

  @Get('comments/count')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOptionallySignedIn()
  @ApiOperation({ summary: 'Count comments', description: "Counts the comments on a draft only for the draft's author." })
  @ApiJsonQuery('where', CommentWhereInput, WHERE_DESCRIPTION)
  @ApiOkResponse({ type: CountResponse })
  @ApiErrors(400)
  async getCommentCount(@CurrentUser() viewer: User | undefined, @Query() { q, where }: CommentCountQuery): Promise<CountResponse> {
    return lastValueFrom(
      this.commentsService.count({ where: this.queryUtils.where(commentsVisibleTo(viewer), this.queryUtils.search('text', q), this.queryUtils.renameWhere(where, COMMENT_FIELD_NAMES)) })
    )
  }

  @Get('comments/:id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOptionallySignedIn()
  @ApiOperation({ summary: 'Get a comment', description: "A comment on a draft only for the draft's author: anyone else gets 404." })
  @ApiOkResponse({ type: Comment })
  @ApiErrors(400, 404)
  async getComment(@CurrentUser() viewer: User | undefined, @Param('id', ParseUUIDPipe) id: string, @Query() { expand }: CommentExpandQuery): Promise<Comment> {
    const record = await lastValueFrom(this.commentsService.findUnique({ id }))

    if (!isCommentVisibleTo(record, viewer)) throw notFoundError()

    const [comment] = await this.expander.comments([record], expand)

    return comment
  }

  @Get('posts/:id/comments')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOptionallySignedIn()
  @ApiTags('posts')
  @ApiOperation({ summary: "List a post's comments", description: "The comments on a draft only for the draft's author." })
  @ApiCommentsQuery()
  @ApiOkResponse({ type: CommentsPage })
  @ApiErrors(400)
  async getPostComments(@CurrentUser() viewer: User | undefined, @Param('id', ParseUUIDPipe) id: string, @Query() query: CommentsQuery): Promise<CommentsPage> {
    return this.findComments(query, viewer, { post: id })
  }

  @Get('posts/:id/comments/events')
  @ApiTags('posts')
  @ApiOperation({
    summary: "Stream a post's new comments",
    description:
      "Server-Sent Events: a `comment-added` event, whose data is the Comment as JSON, each time someone comments on the post. Read it with EventSource. The stream is public, so it leaves out comments on a draft, which only the draft's author can read through the other endpoints."
  })
  @ApiEventStream(COMMENT_ADDED, Comment)
  @ApiErrors(400)
  streamPostComments(@Req() req: FastifyRequest, @Res() res: FastifyReply, @Param('id', ParseUUIDPipe) id: string, @Query() { expand }: CommentExpandQuery): void {
    const events = this.eventBus.events<CommentRecord>(COMMENT_ADDED).pipe(
      // The stream is open to everyone: a comment on a draft is its author's alone
      filter((record) => record.post === id && record.postDraft !== true),
      // Each event is answered in turn, with the stream's request id in the calls it makes
      concatMap((record) =>
        from(requestContext.run({ requestId: req.id }, () => this.expander.comments([record], expand))).pipe(
          map(([data]) => ({ event: COMMENT_ADDED, data })),
          catchError((error: unknown) => {
            this.logger.warn({ err: error, commentId: record.id }, 'Event not sent')

            return EMPTY
          })
        )
      )
    )

    this.eventStreams.stream(res, events)
  }

  @Get('users/:id/comments')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @ApiTags('users')
  @ApiOperation({ summary: "List a user's comments" })
  @ApiCommentsQuery()
  @ApiOkResponse({ type: CommentsPage })
  @ApiErrors(400, 401)
  async getUserComments(@CurrentUser() viewer: User, @Param('id', ParseUUIDPipe) id: string, @Query() query: CommentsQuery): Promise<CommentsPage> {
    return this.findComments(query, viewer, { author: id })
  }

  @Post('comments')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @ApiOperation({ summary: 'Comment on a post', description: "Announced on the post's GET /posts/{id}/comments/events." })
  @ApiCreatedResponse({ type: Comment })
  @ApiErrors(400, 401)
  async createComment(@CurrentUser() user: User, @Body() { text, postId }: CreateCommentInput, @Query() { expand }: CommentExpandQuery): Promise<Comment> {
    // Only on a post the user can see: a draft is its author's alone, and its comments would show it with expand=post
    const post: PostRecord | null = await lastValueFrom(this.postsService.findUnique({ id: postId })).catch(ifNotFound(null))

    if (!post || !isVisibleTo(post, user)) throw userInputError(ERROR_MESSAGES.POST_NOT_FOUND)

    const comment: CommentRecord = await lastValueFrom(
      this.commentsService.create({
        text,
        post: postId,
        author: user.id,
        postDraft: !post.published,
        postAuthor: post.author
      })
    )

    // The post may have been unpublished, or published, meanwhile: its comments were hidden or shown before this one existed
    await this.recheckVisibility(comment)

    // The comment is saved by then: a failure to announce it is logged, so that a retry does not post it twice
    await this.eventBus.publish(COMMENT_ADDED, comment).catch((error: unknown) => this.logger.error({ err: error, commentId: comment.id }, 'Failed to announce a new comment'))

    return (await this.expander.comments([comment], expand))[0]
  }

  @Patch('comments/:id')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @ApiOperation({ summary: 'Edit a comment', description: 'Only its author may.' })
  @ApiOkResponse({ type: Comment })
  @ApiErrors(400, 401, 403, 404)
  async updateComment(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string, @Body() data: UpdateCommentInput, @Query() { expand }: CommentExpandQuery): Promise<Comment> {
    const metadata: Metadata = new Metadata()

    metadata.add(USER_METADATA_KEY, user.id)

    const comment: CommentRecord = await lastValueFrom(
      this.commentsService.update(
        {
          id,
          data: {
            ...data
          }
        },
        metadata
      )
    )

    return (await this.expander.comments([comment], expand))[0]
  }

  @Delete('comments/:id')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a comment', description: 'Only its author may: the comment of another user is answered as not found.' })
  @ApiNoContentResponse()
  @ApiErrors(400, 401, 404)
  async deleteComment(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    const { count } = await lastValueFrom(
      this.commentsService.deleteMany({
        where: JSON.stringify({ id, author: user.id })
      })
    )

    if (count === 0) throw notFoundError()
  }

  /**
   * Brings a new comment in line with its post, which may have changed between createComment's look at it and the
   * comment's creation: a post unpublished meanwhile hid its comments before this one existed, and a draft published
   * meanwhile showed them. A comment whose post can no longer be read (deleted, or the posts service failing) is taken
   * back, and so is one that cannot be hidden on a draft, and the request fails, for the client to retry.
   */
  private async recheckVisibility(comment: CommentRecord): Promise<void> {
    const post: PostRecord | null = await lastValueFrom(this.postsService.findUnique({ id: comment.post }))
      .catch(ifNotFound(null))
      .catch(async (error: unknown) => {
        await this.takeBack(comment)

        throw error
      })

    if (!post) {
      await this.takeBack(comment)

      throw userInputError(ERROR_MESSAGES.POST_NOT_FOUND)
    }

    const draft = !post.published

    if ((comment.postDraft === true) === draft) return

    try {
      await lastValueFrom(this.commentsService.setPostVisibility({ post: post.id, draft, author: post.author }))

      comment.postDraft = draft
    } catch (error) {
      // Left hidden on a post published meanwhile, the comment is its post author's alone until the post changes again:
      // logged. Left visible on a draft, it would show the draft to others.
      if (!draft) return this.logger.error({ err: error, commentId: comment.id }, 'Failed to show a new comment on a post published meanwhile')

      await this.takeBack(comment)

      throw error
    }
  }

  /** Deletes a new comment that must not stay (logged if that fails too). */
  private async takeBack(comment: CommentRecord): Promise<void> {
    await lastValueFrom(this.commentsService.deleteMany({ where: JSON.stringify({ id: comment.id }) })).catch((error: unknown) =>
      this.logger.error({ err: error, commentId: comment.id }, 'Failed to take back a new comment')
    )
  }

  /** A page of the comments the viewer may read, with the query's search, filter, order and expand, within `scope` (such as a post). */
  private async findComments({ q, first, last, before, after, where, orderBy, expand }: CommentsQuery, viewer?: User, scope?: Record<string, string>): Promise<CommentsPage> {
    const page = await lastValueFrom(
      this.commentsService.findMany(
        this.queryUtils.findMany(
          [scope, commentsVisibleTo(viewer), this.queryUtils.search('text', q), this.queryUtils.renameWhere(where, COMMENT_FIELD_NAMES)],
          this.queryUtils.renameOrderBy(orderBy, COMMENT_FIELD_NAMES),
          {
            first,
            last,
            before,
            after
          }
        )
      )
    )

    return toPage(
      page,
      await this.expander.comments(
        page.edges.map(({ node }) => node),
        expand
      )
    )
  }
}
