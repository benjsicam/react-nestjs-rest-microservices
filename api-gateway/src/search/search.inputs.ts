import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsEnum, IsOptional, IsString, Max, MaxLength, MinLength } from 'class-validator'

import { OptionalDateTime, OptionalEnum, OptionalQueryInt, OptionalString, OptionalUuid, toList } from '../commons/decorators'
import { LIMITS } from '../commons/limits.constants'
import { DEFAULT_SEARCH_PAGE_SIZE, MAX_SEARCH_PAGE_SIZE } from './search.constants'

/** A kind of record the search finds. */
export enum SearchType {
  post = 'post',
  comment = 'comment',
  user = 'user'
}

/** The order of search results. */
export enum SearchSort {
  relevance = 'relevance',
  newest = 'newest'
}

/** The parameters of GET /search. */
export class SearchParams {
  @ApiProperty({
    minLength: 1,
    maxLength: LIMITS.SEARCH_QUERY_MAX_LENGTH,
    description: `Words to find, with typos forgiven and the last word completed; "an exact phrase", -excluded, either | or, prefix*. 1 to ${LIMITS.SEARCH_QUERY_MAX_LENGTH} characters.`
  })
  @IsString()
  @MinLength(1)
  @MaxLength(LIMITS.SEARCH_QUERY_MAX_LENGTH)
  q: string

  @ApiPropertyOptional({ enum: SearchType, enumName: 'SearchType', isArray: true, description: 'Only records of these types (every type by default)' })
  @IsOptional()
  @Transform(toList)
  @IsEnum(SearchType, { each: true })
  type?: SearchType[]

  @OptionalUuid({ description: 'Only posts and comments by this user' })
  author?: string

  @OptionalDateTime({ description: 'Only records created at or after this time' })
  from?: string

  @OptionalDateTime({ description: 'Only records created before this time' })
  to?: string

  @OptionalEnum(SearchSort, 'SearchSort', { description: 'relevance: the best matches first, then the newest; newest: the newest first', default: SearchSort.relevance })
  sort?: SearchSort

  @OptionalQueryInt({ description: `The page size, between 1 and ${MAX_SEARCH_PAGE_SIZE}`, minimum: 1, maximum: MAX_SEARCH_PAGE_SIZE, default: DEFAULT_SEARCH_PAGE_SIZE })
  @Max(MAX_SEARCH_PAGE_SIZE)
  first?: number

  @OptionalString({ description: "The page after this cursor (a previous page's pageInfo.endCursor)" })
  after?: string
}
