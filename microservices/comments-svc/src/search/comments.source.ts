import { Comment } from '../generated/prisma/client'
import { PrismaService } from '../prisma/prisma.service'
import { SearchSource } from './search-feed'

/**
 * The comments as the search index keeps them: a comment of a draft is a draft too, which only the post's author finds
 * (see setPostVisibility).
 */
export const commentsSource = (prisma: PrismaService): SearchSource<Comment> => ({
  table: 'comments',
  load: (ids) => prisma.comment.findMany({ where: { id: { in: ids } } }),
  document: ({ id, text, author, post, createdAt, postDraft, postAuthor }) => ({
    type: 'RECORD_TYPE_COMMENT',
    id,
    author: author ?? undefined,
    post: post ?? undefined,
    createdAt: createdAt.toISOString(),
    draft: postDraft,
    owner: postAuthor ?? undefined,
    text: text ?? undefined
  })
})
