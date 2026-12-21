import { Module } from '@nestjs/common'

import { PrismaService } from '../prisma/prisma.service'
import { SEARCH_FEED, SearchFeedController } from './search-feed.controller'
import { SearchFeed } from './search-feed'
import { usersSource } from './users.source'

@Module({
  providers: [{ provide: SEARCH_FEED, useFactory: (prisma: PrismaService) => new SearchFeed(prisma, usersSource(prisma)), inject: [PrismaService] }],
  controllers: [SearchFeedController]
})
export class SearchFeedModule {}
