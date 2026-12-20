import { Module, OnApplicationShutdown } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'

import { AuthModule } from './auth/auth.module'
import { CommentsModule } from './comments/comments.module'
import { HealthModule } from './health/health.module'
import { LoggingModule } from './logging/logging.module'
import { PostsModule } from './posts/posts.module'
import { SearchModule } from './search/search.module'
import { UsersModule } from './users/users.module'
import { shutdownTracing } from './tracing/tracing'

@Module({
  imports: [ConfigModule.forRoot(), LoggingModule, HealthModule, AuthModule, UsersModule, PostsModule, CommentsModule, SearchModule]
})
export class AppModule implements OnApplicationShutdown {
  /**
   * Exports the last spans once everything else has shut down: Nest calls the root module's hook last, so the spans of
   * the requests that were still being served are in.
   */
  onApplicationShutdown(): Promise<void> {
    return shutdownTracing()
  }
}
