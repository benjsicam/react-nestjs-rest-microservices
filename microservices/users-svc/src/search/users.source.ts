import { User } from '../generated/prisma/client'
import { PrismaService } from '../prisma/prisma.service'
import { SearchSource } from './search-feed'

/** The users as the search index keeps them: by name, never by email, which is theirs alone. */
export const usersSource = (prisma: PrismaService): SearchSource<Pick<User, 'id' | 'name' | 'createdAt'>> => ({
  table: 'users',
  // Only what the index keeps: the email and the password hash never leave the service on the feed
  load: (ids) => prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, createdAt: true } }),
  document: ({ id, name, createdAt }) => ({ type: 'RECORD_TYPE_USER', id, createdAt: createdAt.toISOString(), draft: false, name: name ?? undefined })
})
