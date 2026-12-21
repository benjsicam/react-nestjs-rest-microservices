import { status } from '@grpc/grpc-js'
import { Controller, Get, Inject, OnModuleInit, Query, Req, UseGuards } from '@nestjs/common'
import { ClientGrpcProxy } from '@nestjs/microservices'
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger'
import { FastifyRequest } from 'fastify'
import { PinoLogger } from 'nestjs-pino'
import { lastValueFrom } from 'rxjs'

import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard'
import { RateLimiter } from '../auth/rate-limiter'
import { CurrentUser } from '../auth/user.decorator'
import { CommentRecord, toComment } from '../comments/comment.model'
import { isCommentVisibleTo } from '../comments/comment-visibility'
import { ICommentsService } from '../comments/comments.interface'
import { COMMENTS_SERVICE, COMMENTS_SERVICE_CLIENT } from '../comments/comments.constants'
import { findExisting } from '../expand/record-expander'
import { ApiErrors, ApiOptionallySignedIn } from '../http/api-responses'
import { ApiError, ERROR_CODES, ERROR_MESSAGES } from '../http/errors'
import { isVisibleTo, PostRecord, toPost } from '../posts/post.model'
import { IPostsService } from '../posts/posts.interface'
import { POSTS_SERVICE, POSTS_SERVICE_CLIENT } from '../posts/posts.constants'
import { PublicUser, toPublicUser, User } from '../users/user.model'
import { IUsersService } from '../users/users.interface'
import { USERS_SERVICE, USERS_SERVICE_CLIENT } from '../users/users.constants'
import { RecordType, ISearchHit, ISearchService, SearchSortName } from './search.interface'
import { SearchParams, SearchSort, SearchType } from './search.inputs'
import { SearchPage, SearchResult } from './search.model'
import { SEARCH_SERVICE, SEARCH_SERVICE_CLIENT } from './search.constants'

const RECORD_TYPES: Record<SearchType, RecordType> = {
  [SearchType.post]: 'RECORD_TYPE_POST',
  [SearchType.comment]: 'RECORD_TYPE_COMMENT',
  [SearchType.user]: 'RECORD_TYPE_USER'
}

const SORTS: Record<SearchSort, SearchSortName> = {
  [SearchSort.relevance]: 'SEARCH_SORT_RELEVANCE',
  [SearchSort.newest]: 'SEARCH_SORT_NEWEST'
}

/** The gRPC statuses of a search-svc, or an OpenSearch, that is down or too slow for a moment. */
const UNAVAILABLE = new Set<number>([status.UNAVAILABLE, status.DEADLINE_EXCEEDED])

@ApiTags('search')
@Controller()
export class SearchController implements OnModuleInit {
  constructor(
    @Inject(SEARCH_SERVICE_CLIENT)
    private readonly searchServiceClient: ClientGrpcProxy,

    @Inject(POSTS_SERVICE_CLIENT)
    private readonly postsServiceClient: ClientGrpcProxy,

    @Inject(COMMENTS_SERVICE_CLIENT)
    private readonly commentsServiceClient: ClientGrpcProxy,

    @Inject(USERS_SERVICE_CLIENT)
    private readonly usersServiceClient: ClientGrpcProxy,

    private readonly rateLimiter: RateLimiter,

    private readonly logger: PinoLogger
  ) {
    logger.setContext(SearchController.name)
  }

  private searchService: ISearchService

  private postsService: IPostsService

  private commentsService: ICommentsService

  private usersService: IUsersService

  onModuleInit(): void {
    this.searchService = this.searchServiceClient.getService<ISearchService>(SEARCH_SERVICE)
    this.postsService = this.postsServiceClient.getService<IPostsService>(POSTS_SERVICE)
    this.commentsService = this.commentsServiceClient.getService<ICommentsService>(COMMENTS_SERVICE)
    this.usersService = this.usersServiceClient.getService<IUsersService>(USERS_SERVICE)
  }

  @Get('search')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOptionallySignedIn()
  @ApiOperation({
    summary: 'Search posts, comments and users',
    description:
      'The most relevant first (or the newest), with the text around each match. Users are found by name. Drafts, and the comments on them, are found by their author only. Changes are found within a few seconds.'
  })
  @ApiOkResponse({ type: SearchPage })
  @ApiErrors(400, 401, 429, 503)
  async search(@Req() req: FastifyRequest, @CurrentUser() viewer: User | undefined, @Query() params: SearchParams): Promise<SearchPage> {
    await this.rateLimiter.consume(['searchPerIp', req.ip])

    const payload = await lastValueFrom(
      this.searchService.search({
        query: params.q,
        types: (params.type ?? []).map((type) => RECORD_TYPES[type]),
        author: params.author,
        from: params.from,
        to: params.to,
        sort: SORTS[params.sort ?? SearchSort.relevance],
        first: params.first,
        after: params.after,
        viewer: viewer?.id ?? ''
      })
    ).catch((error: unknown) => {
      // Only search fails while OpenSearch or search-svc is down: the rest of the API does not need them
      if (UNAVAILABLE.has((error as { code?: number } | undefined)?.code)) {
        this.logger.warn({ err: error }, 'Search is unavailable')

        throw new ApiError(ERROR_CODES.SERVICE_UNAVAILABLE, ERROR_MESSAGES.SEARCH_UNAVAILABLE)
      }

      throw error
    })

    const { hits } = payload
    const data = await this.results(hits, viewer)

    return {
      data,
      // The cursors are those of the hits searched, shown or not, so that the next page starts after them
      pageInfo: {
        startCursor: hits[0]?.cursor ?? '',
        endCursor: hits[hits.length - 1]?.cursor ?? '',
        hasNextPage: payload.hasNextPage === true,
        hasPreviousPage: Boolean(params.after)
      },
      // The hits left out are not counted either, so that a search whose records fit on one page counts what it shows,
      // and a record the viewer may not see adds nothing to the count
      totalCount: Math.max(0, Number(payload.totalCount ?? 0) - (hits.length - data.length))
    }
  }

  /**
   * The records of hits, read from their services, with their authors (and a comment's post), in the search's order.
   * The index lags behind the services by a moment: a record deleted since is left out, and so is one that the viewer
   * may no longer read (a post unpublished since).
   */
  private async results(hits: ISearchHit[], viewer?: User): Promise<SearchResult[]> {
    const idsOf = (type: RecordType): string[] => hits.filter((hit) => hit.type === type).map(({ id }) => id)

    const [posts, comments] = await Promise.all([
      findExisting<PostRecord>(this.postsService, idsOf('RECORD_TYPE_POST')),
      findExisting<CommentRecord>(this.commentsService, idsOf('RECORD_TYPE_COMMENT'))
    ])

    // The authors of the posts and comments, the users found, and the posts of the comments, in two calls
    const [users, commented] = await Promise.all([
      findExisting<User>(this.usersService, [...idsOf('RECORD_TYPE_USER'), ...[...posts.values()].map(({ author }) => author), ...[...comments.values()].map(({ author }) => author)]),
      findExisting<PostRecord>(
        this.postsService,
        [...comments.values()].map(({ post }) => post)
      )
    ])

    const userOf = (id: string): PublicUser | undefined => (users.has(id) ? toPublicUser(users.get(id)) : undefined)

    return hits.flatMap((hit): SearchResult[] => {
      const found = { score: hit.score, cursor: hit.cursor, highlights: hit.highlights ?? [] }

      switch (hit.type) {
        case 'RECORD_TYPE_POST': {
          const post = posts.get(hit.id)

          if (!post || !isVisibleTo(post, viewer)) return []

          return [{ ...found, type: SearchType.post, post: toPost(post, { author: userOf(post.author) }) }]
        }
        case 'RECORD_TYPE_COMMENT': {
          const comment = comments.get(hit.id)

          if (!comment || !isCommentVisibleTo(comment, viewer)) return []

          const post = commented.get(comment.post)

          return [{ ...found, type: SearchType.comment, comment: toComment(comment, { author: userOf(comment.author), post: post && isVisibleTo(post, viewer) ? toPost(post) : undefined }) }]
        }
        case 'RECORD_TYPE_USER': {
          const user = userOf(hit.id)

          return user ? [{ ...found, type: SearchType.user, user }] : []
        }
        default:
          this.logger.warn({ type: hit.type }, 'Search found a record of an unknown type')

          return []
      }
    })
  }
}
