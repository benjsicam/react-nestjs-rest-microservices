import { Module, OnApplicationShutdown } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'

import { CacheModule } from './cache/cache.module'
import { HealthModule } from './health/health.module'
import { LoggingModule } from './logging/logging.module'
import { PrismaModule } from './prisma/prisma.module'
import { UsersModule } from './users/users.module'
import { SearchFeedModule } from './search/search-feed.module'
import { shutdownTracing } from './tracing/tracing'

@Module({
  imports: [ConfigModule.forRoot(), LoggingModule, PrismaModule, CacheModule, HealthModule, UsersModule, SearchFeedModule]
})
export class AppModule implements OnApplicationShutdown {
  /**
   * Exports the last spans once everything else has shut down: Nest calls the root module's hook last, so the spans of
   * the calls that were still being served are in.
   */
  onApplicationShutdown(): Promise<void> {
    return shutdownTracing()
  }
}
