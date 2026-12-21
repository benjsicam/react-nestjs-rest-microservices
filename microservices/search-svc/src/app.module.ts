import { Module, OnApplicationShutdown } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'

import { HealthModule } from './health/health.module'
import { LoggingModule } from './logging/logging.module'
import { SearchModule } from './search/search.module'
import { shutdownTracing } from './tracing/tracing'

@Module({
  imports: [ConfigModule.forRoot(), LoggingModule, SearchModule, HealthModule]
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
