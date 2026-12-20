/** The proto package of search, its gRPC services, and the methods of the search feeds that search-svc reads. */
export const SEARCH_PACKAGE = 'search'
export const SEARCH_SERVICE = 'SearchService'
export const SEARCH_FEED_SERVICE = 'SearchFeedService'
export const SEARCH_FEED_METHODS = {
  LIST_CHANGES: 'listChanges',
  ACK_CHANGES: 'ackChanges',
  QUEUE_REINDEX: 'queueReindex'
} as const

/** The injection tokens of the index, the indexer and the search feeds' clients. */
export const SEARCH_INDEX = 'SearchIndex'
export const INDEXER = 'Indexer'
export const FEEDS = 'SearchFeeds'
