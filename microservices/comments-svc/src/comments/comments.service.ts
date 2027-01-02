import { Injectable } from '@nestjs/common'

import { PrismaService } from '../prisma/prisma.service'
import { EntityCache } from '../cache/entity-cache'
import { idLookup, idLookupConnection } from '../cache/id-lookup'
import { ICommentsService, IPostVisibility } from './comments.interface'
import { IConnection } from '../commons/cursor-pagination.interface'
import { IFindFirstArgs, IFindManyArgs, IWhereArgs, Where } from '../commons/query-args.interface'
import { paginate } from '../commons/cursor-pagination'
import { requireWhere } from '../commons/query-args'
import { notFound } from '../commons/rpc-errors'
import { serialize } from '../commons/serialize'

import { CommentDto } from './comment.dto'

const CREATE_FIELDS = ['text', 'author', 'post', 'postDraft', 'postAuthor'] as const

/**
 * What an update changes: the text, as its author edits it. A comment stays on its post and with its author, and its
 * post's visibility is setPostVisibility's to change, for every comment of the post at once.
 */
const UPDATE_FIELDS = ['text'] as const

const ENTITY = 'comment'

/** How many records deleteMany looks up, uncaches and deletes at a time. */
export const DELETE_BATCH_SIZE = 1000

/** How many records setPostVisibility looks up, uncaches and updates at a time. */
export const VISIBILITY_BATCH_SIZE = 500

const pick = (data: CommentDto, fields: readonly (keyof CommentDto)[]): Record<string, any> => Object.fromEntries(fields.filter((field) => data[field] !== undefined).map((field) => [field, data[field]]))

@Injectable()
export class CommentsService implements ICommentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: EntityCache
  ) {}

  /** A page of comments. A lookup by ids (see idLookup) reads through the cache. */
  async findMany(args: IFindManyArgs = {}): Promise<IConnection<CommentDto>> {
    const ids = idLookup(args)

    if (ids) {
      return idLookupConnection(await this.cache.readMany(ENTITY, ids, async (missing) => (await this.prisma.comment.findMany({ where: { id: { in: missing } } })).map(serialize)))
    }

    const { edges, pageInfo } = await paginate(this.prisma.comment, args)

    return {
      pageInfo,
      edges: edges.map(({ node, cursor }) => ({ node: serialize(node), cursor }))
    }
  }

  /** The comment, from the cache when it holds it. */
  async findUnique(id: string): Promise<CommentDto | null> {
    return this.cache.read(ENTITY, id, async () => serialize(await this.prisma.comment.findUnique(id)))
  }

  async findFirst({ where, select }: IFindFirstArgs = {}): Promise<CommentDto | null> {
    return serialize(await this.prisma.comment.findFirst({ where, select }))
  }

  async count({ where }: IWhereArgs = {}): Promise<number> {
    return this.prisma.comment.count({ where })
  }

  async create(comment: CommentDto): Promise<CommentDto> {
    return serialize(await this.prisma.comment.create(pick(comment, CREATE_FIELDS)))
  }

  async update(id: string, comment: CommentDto): Promise<CommentDto> {
    const record = await this.prisma.comment.findUnique(id, { select: { id: true } })

    if (!record) throw notFound()

    const updated = await this.cache.write(ENTITY, [id], () => this.prisma.comment.update(id, pick(comment, UPDATE_FIELDS)))

    // Deleted in between
    if (!updated) throw notFound()

    return serialize(updated)
  }

  async deleteMany({ where }: IWhereArgs): Promise<number> {
    requireWhere(where)

    let deleted = 0

    // In batches, each looking its ids up first, to uncache exactly the records it deletes; until a batch is not full
    for (;;) {
      const ids = (await this.prisma.comment.findMany({ where, select: { id: true }, take: DELETE_BATCH_SIZE })).map(({ id }) => id)

      if (ids.length === 0) return deleted

      const count = await this.cache.write(ENTITY, ids, () => this.prisma.comment.deleteMany({ where: { AND: [where, { id: { in: ids } }] } }))

      deleted += count

      if (ids.length < DELETE_BATCH_SIZE) return deleted
    }
  }

  /**
   * Records, on every comment of a post, whether the post is a draft and who wrote it. In batches, each uncaching the
   * records it changes; a changed comment no longer matches, so that the loop ends once none is left. Each comment
   * keeps its updatedAt, which Prisma would otherwise move: the comment itself has not changed. Each is written only
   * if its version is still the one read, so that an edit in between keeps its updatedAt; such a comment still
   * differs, and the next batch takes it again.
   */
  async setPostVisibility({ post, draft, author }: IPostVisibility): Promise<number> {
    const where: Where = { post, OR: [{ postDraft: !draft }, { postAuthor: null }, { postAuthor: { not: author } }] }

    let updated = 0

    for (;;) {
      const records = await this.prisma.comment.findMany({ where, select: { id: true, updatedAt: true, version: true }, take: VISIBILITY_BATCH_SIZE })

      if (records.length === 0) return updated

      const changed = await this.cache.write(
        ENTITY,
        records.map(({ id }) => id),
        () =>
          this.prisma.transaction(async (comments) => {
            let count = 0

            for (const { id, updatedAt, version } of records) count += await comments.updateMany({ where: { id, version }, data: { postDraft: draft, postAuthor: author, updatedAt } })

            return count
          })
      )

      updated += changed

      if (records.length < VISIBILITY_BATCH_SIZE && changed === records.length) return updated
    }
  }
}
