import { Post } from '../generated/prisma/client'
import { PrismaService } from '../prisma/prisma.service'
import { SearchSource } from './search-feed'

/** The posts as the search index keeps them: a post that is not published is a draft, which only its author finds. */
export const postsSource = (prisma: PrismaService): SearchSource<Post> => ({
  table: 'posts',
  load: (ids) => prisma.post.findMany({ where: { id: { in: ids } } }),
  document: ({ id, title, body, published, author, createdAt }) => ({
    type: 'RECORD_TYPE_POST',
    id,
    author: author ?? undefined,
    createdAt: createdAt.toISOString(),
    draft: published !== true,
    owner: author ?? undefined,
    title,
    body: body ?? undefined
  })
})
