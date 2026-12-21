import { join } from 'node:path'

import { BeforeApplicationShutdown, Inject, Module, OnApplicationBootstrap } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { ClientGrpcProxy, ClientProxyFactory, Transport } from '@nestjs/microservices'
import { PinoLogger } from 'nestjs-pino'
import { lastValueFrom, Observable } from 'rxjs'

import { ENV } from '../commons/env.constants'
import { OpenSearch } from '../opensearch/opensearch'
import { deadlineInterceptor } from './deadline'
import { DEFAULT_POLL_INTERVAL_MS, Feed, FeedClient, Indexer } from './indexer'
import { SearchController } from './search.controller'
import { SearchIndex } from './search-index'
import { FEEDS, INDEXER, SEARCH_FEED_SERVICE, SEARCH_INDEX, SEARCH_PACKAGE } from './search.constants'
import { RecordType } from './search.interface'

/** How long a call to a search feed may take: a reindex queues every record of a service in one statement. */
export const FEED_TIMEOUT_MS = 30_000

/** The services whose records are indexed, and the variables that say where they are. */
const FEED_URLS: [RecordType, string][] = [
  ['RECORD_TYPE_USER', ENV.USERS_SVC_URL],
  ['RECORD_TYPE_POST', ENV.POSTS_SVC_URL],
  ['RECORD_TYPE_COMMENT', ENV.COMMENTS_SVC_URL]
]

type Observed<T> = { [K in keyof T]: T[K] extends (input: infer I) => Promise<infer O> ? (input: I) => Observable<O> : never }

/** A feed's client, and its connection to the service, to close once indexing has stopped. */
export interface FeedConnection extends FeedClient {
  close(): void
}

/** A feed, with a client whose connection the module closes when the application shuts down. */
export interface ConnectedFeed extends Feed {
  client: FeedConnection
}

/** A feed's client, from a gRPC client of its service: int64 sequences as decimal strings, which no number rounds. */
export const feedClient = (url: string): FeedConnection => {
  const grpc = ClientProxyFactory.create({
    transport: Transport.GRPC,
    options: {
      url,
      package: SEARCH_PACKAGE,
      protoPath: join(__dirname, '../_proto/search.proto'),
      loader: { keepCase: true, enums: String, longs: String, oneofs: true, arrays: true },
      channelOptions: { interceptors: [deadlineInterceptor(FEED_TIMEOUT_MS)] }
    }
  }) as ClientGrpcProxy
  let service: Observed<FeedClient> | undefined
  const feed = () => (service ??= grpc.getService<Observed<FeedClient>>(SEARCH_FEED_SERVICE))

  return {
    listChanges: (input) => lastValueFrom(feed().listChanges(input)),
    ackChanges: (input) => lastValueFrom(feed().ackChanges(input)),
    queueReindex: (input) => lastValueFrom(feed().queueReindex(input)),
    close: () => grpc.close()
  }
}

const required = (config: ConfigService, name: string): string => {
  const value = config.get<string>(name)?.trim()

  if (!value) throw new Error(`${name} is not set`)

  return value
}

/** OpenSearch, the index, the indexer that keeps it up to date with the services' feeds, and the SearchService. */
@Module({
  imports: [ConfigModule],
  controllers: [SearchController],
  providers: [
    {
      provide: SEARCH_INDEX,
      inject: [ConfigService, PinoLogger],
      useFactory: (config: ConfigService, logger: PinoLogger) => {
        const openSearch = new OpenSearch({
          url: config.get<string>(ENV.OPENSEARCH_URL) || 'http://localhost:9200',
          username: config.get<string>(ENV.OPENSEARCH_USERNAME),
          password: config.get<string>(ENV.OPENSEARCH_PASSWORD)
        })

        logger.setContext(SearchIndex.name)

        return new SearchIndex(openSearch, config.get<string>(ENV.SEARCH_INDEX) || 'blog-search', logger)
      }
    },
    {
      provide: FEEDS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): ConnectedFeed[] => FEED_URLS.map(([type, name]) => ({ type, client: feedClient(required(config, name)) }))
    },
    {
      provide: INDEXER,
      inject: [SEARCH_INDEX, FEEDS, ConfigService, PinoLogger],
      useFactory: (index: SearchIndex, feeds: Feed[], config: ConfigService, logger: PinoLogger) => {
        logger.setContext(Indexer.name)

        return new Indexer(index, feeds, logger, Number(config.get<string>(ENV.SEARCH_POLL_INTERVAL_MS)) || DEFAULT_POLL_INTERVAL_MS)
      }
    }
  ],
  exports: [SEARCH_INDEX]
})
export class SearchModule implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(
    @Inject(INDEXER) private readonly indexer: Indexer,
    @Inject(FEEDS) private readonly feeds: ConnectedFeed[]
  ) {}

  /** Indexes in the background, once the gRPC server is up: searches are answered while the index fills. */
  onApplicationBootstrap(): void {
    this.indexer.start()
  }

  /**
   * Stops indexing before the process exits, after the batch being indexed, then closes the feeds' connections, which
   * nothing else closes: they are not clients of a ClientsModule.
   */
  async beforeApplicationShutdown(): Promise<void> {
    try {
      await this.indexer.stop()
    } finally {
      for (const { client } of this.feeds) client.close()
    }
  }
}
