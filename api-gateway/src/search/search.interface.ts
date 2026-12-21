import { Observable } from 'rxjs'

/** The messages of search.proto, as the gRPC loader gives and takes them (enums as their names). */

export type RecordType = 'RECORD_TYPE_UNSPECIFIED' | 'RECORD_TYPE_POST' | 'RECORD_TYPE_COMMENT' | 'RECORD_TYPE_USER'

export type SearchSortName = 'SEARCH_SORT_RELEVANCE' | 'SEARCH_SORT_NEWEST'

export interface ISearchInput {
  query: string
  types?: RecordType[]
  author?: string
  from?: string
  to?: string
  sort?: SearchSortName
  first?: number
  after?: string
  /** The user searching, who finds their own drafts and the comments on them; "" when signed out */
  viewer?: string
}

export interface ISearchHit {
  type: RecordType
  id: string
  score: number
  highlights: { field: string; parts: { text: string; match: boolean }[] }[]
  cursor: string
}

export interface ISearchPayload {
  hits: ISearchHit[]
  totalCount: number
  hasNextPage: boolean
}

export interface ISearchService {
  search(input: ISearchInput): Observable<ISearchPayload>
}
