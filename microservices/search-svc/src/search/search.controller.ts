import { Controller, Inject } from '@nestjs/common'
import { GrpcMethod } from '@nestjs/microservices'

import { parseQuery, searchBody, searchPayload } from './query'
import { SEARCH_INDEX, SEARCH_SERVICE } from './search.constants'
import { SearchIndex } from './search-index'
import { SearchInput, SearchPayload } from './search.interface'

/**
 * The SearchService: a page of the posts, comments and users (by name) a query finds, that the viewer may see (see
 * searchBody). An index that cannot be searched (OpenSearch down, or the index not created yet) is UNAVAILABLE.
 */
@Controller()
export class SearchController {
  constructor(@Inject(SEARCH_INDEX) private readonly index: SearchIndex) {}

  @GrpcMethod(SEARCH_SERVICE, 'search')
  async search(input: SearchInput): Promise<SearchPayload> {
    const query = parseQuery(input)

    return searchPayload(query, await this.index.openSearch.search(this.index.alias, searchBody(query)))
  }
}
