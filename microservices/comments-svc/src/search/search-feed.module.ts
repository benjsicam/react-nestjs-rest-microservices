import { Module } from '@nestjs/common'

import { PrismaService } from '../prisma/prisma.service'
import { SEARCH_FEED, SearchFeedController } from './search-feed.controller'
import { SearchFeed } from './search-feed'
import { commentsSource } from './comments.source'

@Module({
  providers: [{ provide: SEARCH_FEED, useFactory: (prisma: PrismaService) => new SearchFeed(prisma, commentsSource(prisma)), inject: [PrismaService] }],
  controllers: [SearchFeedController]
})
export class SearchFeedModule {}
