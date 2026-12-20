/** The messages of search.proto, as the gRPC loader gives and takes them (enums as their names). */

export type RecordType = 'RECORD_TYPE_UNSPECIFIED' | 'RECORD_TYPE_POST' | 'RECORD_TYPE_COMMENT' | 'RECORD_TYPE_USER'

export type SearchSort = 'SEARCH_SORT_RELEVANCE' | 'SEARCH_SORT_NEWEST'

/** A record as the search index keeps it: never a user's email. */
export interface SearchDocument {
  type: RecordType
  id: string
  author?: string
  post?: string
  createdAt?: string
  draft?: boolean
  owner?: string
  title?: string
  body?: string
  text?: string
  name?: string
}

/** A change of a search feed: int64 sequences as decimal strings (the longs option of the loader). */
export interface SearchChange {
  sequence: string
  id: string
  document?: SearchDocument | null
}

export interface SearchInput {
  query?: string
  types?: RecordType[]
  author?: string
  from?: string
  to?: string
  sort?: SearchSort
  first?: number
  after?: string
  viewer?: string
}

export interface HighlightPart {
  text: string
  match: boolean
}

export interface Highlight {
  field: string
  parts: HighlightPart[]
}

export interface SearchHit {
  type: RecordType
  id: string
  score: number
  highlights: Highlight[]
  cursor: string
}

export interface SearchPayload {
  hits: SearchHit[]
  totalCount: number
  hasNextPage: boolean
}
