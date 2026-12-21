import { Controller, Inject } from '@nestjs/common'
import { GrpcMethod } from '@nestjs/microservices'

import { SEARCH_FEED_METHODS, SEARCH_FEED_SERVICE, SearchChange, SearchFeed } from './search-feed'

/** The token of the service's SearchFeed. */
export const SEARCH_FEED = 'SearchFeed'

/** The SearchFeedService that search-svc reads (see search-feed.ts). */
@Controller()
export class SearchFeedController {
  constructor(@Inject(SEARCH_FEED) private readonly feed: SearchFeed<unknown>) {}

  @GrpcMethod(SEARCH_FEED_SERVICE, SEARCH_FEED_METHODS.LIST_CHANGES)
  async listChanges({ pageSize }: { pageSize?: number }): Promise<{ changes: SearchChange[] }> {
    return { changes: await this.feed.listChanges(pageSize) }
  }

  @GrpcMethod(SEARCH_FEED_SERVICE, SEARCH_FEED_METHODS.ACK_CHANGES)
  async ackChanges({ sequences }: { sequences?: unknown[] }): Promise<Record<string, never>> {
    await this.feed.ackChanges(sequences)

    return {}
  }

  @GrpcMethod(SEARCH_FEED_SERVICE, SEARCH_FEED_METHODS.QUEUE_REINDEX)
  async queueReindex(): Promise<{ lastSequence: string }> {
    return { lastSequence: await this.feed.queueReindex() }
  }
}
