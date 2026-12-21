import { applyDecorators, Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, OnModuleInit, Param, ParseUUIDPipe, Patch, Post as HttpPost, Query, Req, Res, UseGuards } from '@nestjs/common'
import { ClientGrpcProxy } from '@nestjs/microservices'
import { ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger'
import { Metadata } from '@grpc/grpc-js'
import { FastifyReply, FastifyRequest } from 'fastify'
import { PinoLogger } from 'nestjs-pino'
import { catchError, concatMap, EMPTY, from, lastValueFrom, map } from 'rxjs'

import { IPostsService } from './posts.interface'
import { isVisibleTo, Post, PostRecord, PostsPage, visibleTo } from './post.model'
import { CreatePostInput, POST_FIELD_NAMES, PostCountQuery, PostExpandQuery, PostOrderByInput, PostsQuery, PostWhereInput, UpdatePostInput } from './post.inputs'
import { JwtAuthGuard } from '../auth/jwt-auth.guard'
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard'
import { CurrentUser } from '../auth/user.decorator'
import { User } from '../users/user.model'

import { CountResponse } from '../commons/commons.dto'
import { toPage } from '../commons/commons.interface'
import { ApiJsonQuery } from '../commons/decorators'
import { EventBus } from '../commons/event-bus'
import { ApiErrors, ApiEventStream, ApiOptionallySignedIn, ApiSignedIn } from '../http/api-responses'
import { notFoundError } from '../http/errors'
import { EventStreams } from '../http/event-streams'
import { RecordExpander } from '../expand/record-expander'
import { requestContext } from '../logging/request-context'
import { QueryUtils } from '../utils/query.utils'
import { EVENT_BUS } from '../commons/commons.constants'
import { POSTS_SERVICE_CLIENT, POSTS_SERVICE, POST_ADDED } from './posts.constants'
import { ICommentsService } from '../comments/comments.interface'
import { COMMENTS_SERVICE, COMMENTS_SERVICE_CLIENT } from '../comments/comments.constants'
import { USER_METADATA_KEY } from '../grpc/client-options'

const WHERE_DESCRIPTION = 'A filter of the posts, as JSON, e.g. {"published":{"equals":true}}. Combined with q using AND.'
const ORDER_BY_DESCRIPTION = 'The order of the posts, as JSON, e.g. [{"createdAt":"desc"}]'

/** Documents the JSON parameters of the post lists. */
const ApiPostsQuery = (): MethodDecorator => applyDecorators(ApiJsonQuery('where', PostWhereInput, WHERE_DESCRIPTION), ApiJsonQuery('orderBy', PostOrderByInput, ORDER_BY_DESCRIPTION, true))

@ApiTags('posts')
@Controller()
export class PostsController implements OnModuleInit {
  constructor(
    @Inject(POSTS_SERVICE_CLIENT)
    private readonly postsServiceClient: ClientGrpcProxy,

    @Inject(COMMENTS_SERVICE_CLIENT)
    private readonly commentsServiceClient: ClientGrpcProxy,

    @Inject(EVENT_BUS)
    private readonly eventBus: EventBus,

    private readonly expander: RecordExpander,

    private readonly queryUtils: QueryUtils,

    private readonly eventStreams: EventStreams,

    private readonly logger: PinoLogger
  ) {
    logger.setContext(PostsController.name)
  }

  private postsService: IPostsService

  private commentsService: ICommentsService

  onModuleInit(): void {
    this.postsService = this.postsServiceClient.getService<IPostsService>(POSTS_SERVICE)
    this.commentsService = this.commentsServiceClient.getService<ICommentsService>(COMMENTS_SERVICE)
  }

  @Get('posts')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOptionallySignedIn()
  @ApiOperation({
    summary: 'List posts',
    description: 'A page of the published posts, and the drafts of the signed-in user, searched by title with q. Filter with {"published":{"equals":true}} for the published ones only.'
  })
  @ApiPostsQuery()
  @ApiOkResponse({ type: PostsPage })
  @ApiErrors(400)
  async getPosts(@CurrentUser() viewer: User | undefined, @Query() query: PostsQuery): Promise<PostsPage> {
    return this.findPosts(query, visibleTo(viewer))
  }

  @Get('posts/count')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOptionallySignedIn()
  @ApiOperation({ summary: 'Count posts', description: 'Counts the published posts, and the drafts of the signed-in user.' })
  @ApiJsonQuery('where', PostWhereInput, WHERE_DESCRIPTION)
  @ApiOkResponse({ type: CountResponse })
  @ApiErrors(400)
  async getPostCount(@CurrentUser() viewer: User | undefined, @Query() { q, where }: PostCountQuery): Promise<CountResponse> {
    return lastValueFrom(this.postsService.count({ where: this.queryUtils.where(visibleTo(viewer), this.queryUtils.search('title', q), this.queryUtils.renameWhere(where, POST_FIELD_NAMES)) }))
  }

  @Get('posts/events')
  @ApiOperation({
    summary: 'Stream new posts',
    description: 'Server-Sent Events: a `post-added` event, whose data is the Post as JSON, each time a post is published (created published, or a draft published). Read it with EventSource.'
  })
  @ApiEventStream(POST_ADDED, Post)
  @ApiErrors(400)
  streamPosts(@Req() req: FastifyRequest, @Res() res: FastifyReply, @Query() { expand }: PostExpandQuery): void {
    const events = this.eventBus.events<PostRecord>(POST_ADDED).pipe(
      // Each event is answered in turn, with the stream's request id in the calls it makes
      concatMap((record) =>
        from(requestContext.run({ requestId: req.id }, () => this.expander.posts([record], expand))).pipe(
          map(([data]) => ({ event: POST_ADDED, data })),
          catchError((error: unknown) => {
            this.logger.warn({ err: error, postId: record.id }, 'Event not sent')

            return EMPTY
          })
        )
      )
    )

    this.eventStreams.stream(res, events)
  }

  @Get('posts/:id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOptionallySignedIn()
  @ApiOperation({ summary: 'Get a post', description: 'A draft only for its author: anyone else gets 404.' })
  @ApiOkResponse({ type: Post })
  @ApiErrors(400, 404)
  async getPost(@CurrentUser() viewer: User | undefined, @Param('id', ParseUUIDPipe) id: string, @Query() { expand }: PostExpandQuery): Promise<Post> {
    const record = await lastValueFrom(this.postsService.findUnique({ id }))

    if (!isVisibleTo(record, viewer)) throw notFoundError()

    const [post] = await this.expander.posts([record], expand)

    return post
  }

  @Get('me/posts')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @ApiTags('me')
  @ApiOperation({ summary: "List the signed-in user's posts", description: 'A page of their posts, drafts included.' })
  @ApiPostsQuery()
  @ApiOkResponse({ type: PostsPage })
  @ApiErrors(400, 401)
  async getMyPosts(@CurrentUser() user: User, @Query() query: PostsQuery): Promise<PostsPage> {
    return this.findPosts(query, { author: user.id })
  }

  @Get('users/:id/posts')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @ApiTags('users')
  @ApiOperation({ summary: "List a user's posts", description: 'A page of the posts the user published, and their drafts too when they are the signed-in user.' })
  @ApiPostsQuery()
  @ApiOkResponse({ type: PostsPage })
  @ApiErrors(400, 401)
  async getUserPosts(@CurrentUser() viewer: User, @Param('id', ParseUUIDPipe) id: string, @Query() query: PostsQuery): Promise<PostsPage> {
    return this.findPosts(query, { AND: [{ author: id }, visibleTo(viewer)] })
  }

  @HttpPost('posts')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @ApiOperation({ summary: 'Write a post', description: 'A published post is announced on GET /posts/events.' })
  @ApiCreatedResponse({ type: Post })
  @ApiErrors(400, 401)
  async createPost(@CurrentUser() user: User, @Body() data: CreatePostInput, @Query() { expand }: PostExpandQuery): Promise<Post> {
    const post = await lastValueFrom(
      this.postsService.create({
        ...data,
        author: user.id
      })
    )

    // The stream of new posts is open to everyone, so a draft must never reach it
    if (post.published) await this.eventBus.publish(POST_ADDED, post)

    return (await this.expander.posts([post], expand))[0]
  }

  @Patch('posts/:id')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @ApiOperation({
    summary: 'Edit a post',
    description: 'Only its author may. A draft that this publishes is announced on GET /posts/events. Unpublishing a post hides its comments from everyone but its author, until it is published again.'
  })
  @ApiOkResponse({ type: Post })
  @ApiErrors(400, 401, 403, 404)
  async updatePost(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string, @Body() data: UpdatePostInput, @Query() { expand }: PostExpandQuery): Promise<Post> {
    const metadata: Metadata = new Metadata()

    metadata.add(USER_METADATA_KEY, user.id)

    // A draft that this update publishes is announced then, as createPost announces a post created published
    const wasDraft = data.published === true && (await this.isDraft(id))

    // The comments of a post that becomes a draft are hidden before it changes, and only when the caller is its
    // author: if that fails, the post stays published, with its comments (shown again if some were hidden by then)
    let unpublishing = false
    let wasPublished = false

    if (data.published === false) {
      const current = await lastValueFrom(this.postsService.findUnique({ id }))

      if (current.author === user.id) {
        unpublishing = true
        wasPublished = current.published === true

        await lastValueFrom(this.commentsService.setPostVisibility({ post: id, draft: true, author: user.id })).catch(async (error: unknown) => {
          if (wasPublished) await this.showCommentsAgain(id, user.id)

          throw error
        })
      }
    }

    const post = await lastValueFrom(
      this.postsService.update(
        {
          id,
          data: {
            ...data
          }
        },
        metadata
      )
    ).catch(async (error: unknown) => {
      // The post did not change: its comments, hidden for it, are shown again
      if (wasPublished) await this.showCommentsAgain(id, user.id)

      throw error
    })

    // Hidden again once the post is a draft: a comment created meanwhile, by someone who found the post published, is
    // hidden too (createComment checks the post once more after it creates one). A failure is answered as one, so that
    // the client retries: the update is idempotent
    if (unpublishing && !post.published) await lastValueFrom(this.commentsService.setPostVisibility({ post: id, draft: true, author: user.id }))

    // Announced first: a retry after a failure below finds the post published already, and would not announce it. The
    // post is saved by then, so a failure to announce it is logged
    if (wasDraft && post.published) await this.eventBus.publish(POST_ADDED, post).catch((error: unknown) => this.logger.error({ err: error, postId: id }, 'Failed to announce a published post'))

    // Shown again once it is published. A failure is answered as one, so that the client retries: the update is idempotent
    if (post.published && data.published === true) await lastValueFrom(this.commentsService.setPostVisibility({ post: id, draft: false, author: post.author }))

    return (await this.expander.posts([post], expand))[0]
  }

  /** Shows again the comments of a post that stays published (logged if that fails). */
  private async showCommentsAgain(post: string, author: string): Promise<void> {
    await lastValueFrom(this.commentsService.setPostVisibility({ post, draft: false, author })).catch((error: unknown) =>
      this.logger.error({ err: error, postId: post }, 'Failed to show again the comments of a post that stayed published')
    )
  }

  @Delete('posts/:id')
  @UseGuards(JwtAuthGuard)
  @ApiSignedIn()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a post', description: 'Only its author may: the post of another user is answered as not found. Its comments are deleted with it.' })
  @ApiNoContentResponse()
  @ApiErrors(400, 401, 404)
  async deletePost(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    const { count } = await lastValueFrom(
      this.postsService.deleteMany({
        where: JSON.stringify({ id, author: user.id })
      })
    )

    if (count === 0) throw notFoundError()

    // The post is gone by then: a failure here is logged, not answered as one that the client would retry, finding no post
    await lastValueFrom(this.commentsService.deleteMany({ where: JSON.stringify({ post: id }) })).catch((error: unknown) =>
      this.logger.error({ err: error, postId: id }, 'Failed to delete the comments of a deleted post')
    )
  }

  /** A page of posts, with the query's search, filter, order and expand, within `scope` (such as an author). */
  private async findPosts({ q, first, last, before, after, where, orderBy, expand }: PostsQuery, scope?: Record<string, unknown>): Promise<PostsPage> {
    const page = await lastValueFrom(
      this.postsService.findMany(
        this.queryUtils.findMany([scope, this.queryUtils.search('title', q), this.queryUtils.renameWhere(where, POST_FIELD_NAMES)], this.queryUtils.renameOrderBy(orderBy, POST_FIELD_NAMES), {
          first,
          last,
          before,
          after
        })
      )
    )

    return toPage(
      page,
      await this.expander.posts(
        page.edges.map(({ node }) => node),
        expand
      )
    )
  }

  private async isDraft(id: string): Promise<boolean> {
    const { count } = await lastValueFrom(this.postsService.count({ where: JSON.stringify({ id, published: false }) }))

    return count > 0
  }
}
