import { ApiProperty, ApiPropertyOptional, ApiSchema } from '@nestjs/swagger'

import { OptionalBoolean, OptionalDateTime, OptionalEnum, OptionalInt, OptionalNested, OptionalQueryInt, OptionalString, OptionalUuid } from './decorators'
import { MAX_PAGE_SIZE } from './commons.constants'

// Filter and sort inputs. They mirror Prisma Client's where and orderBy inputs, and are passed through to the
// microservices as they are (with the API's field names, such as authorId, mapped to the services' own).

export enum SortOrder {
  asc = 'asc',
  desc = 'desc'
}

export enum QueryMode {
  default = 'default',
  insensitive = 'insensitive'
}

@ApiSchema({ name: 'NestedStringFilter' })
export class NestedStringFilter {
  @OptionalString()
  equals?: string;

  @OptionalString({}, true)
  in?: string[]

  @OptionalString({}, true)
  notIn?: string[]

  @OptionalString()
  lt?: string

  @OptionalString()
  lte?: string

  @OptionalString()
  gt?: string

  @OptionalString()
  gte?: string

  @OptionalString()
  contains?: string

  @OptionalString()
  startsWith?: string

  @OptionalString()
  endsWith?: string

  @OptionalNested(() => NestedStringFilter)
  not?: NestedStringFilter
}

@ApiSchema({ name: 'StringFilter' })
export class StringFilter extends NestedStringFilter {
  @OptionalEnum(QueryMode, 'QueryMode')
  mode?: QueryMode
}

@ApiSchema({ name: 'UuidFilter' })
export class UuidFilter {
  @OptionalUuid()
  equals?: string;

  @OptionalUuid({}, true)
  in?: string[]

  @OptionalUuid({}, true)
  notIn?: string[]

  @OptionalNested(() => UuidFilter)
  not?: UuidFilter
}

@ApiSchema({ name: 'IntFilter' })
export class IntFilter {
  @OptionalInt()
  equals?: number;

  @OptionalInt({}, true)
  in?: number[]

  @OptionalInt({}, true)
  notIn?: number[]

  @OptionalInt()
  lt?: number

  @OptionalInt()
  lte?: number

  @OptionalInt()
  gt?: number

  @OptionalInt()
  gte?: number

  @OptionalNested(() => IntFilter)
  not?: IntFilter
}

@ApiSchema({ name: 'BoolFilter' })
export class BoolFilter {
  @OptionalBoolean()
  equals?: boolean

  @OptionalNested(() => BoolFilter)
  not?: BoolFilter
}

@ApiSchema({ name: 'DateTimeFilter' })
export class DateTimeFilter {
  @OptionalDateTime()
  equals?: string;

  @OptionalDateTime({}, true)
  in?: string[]

  @OptionalDateTime({}, true)
  notIn?: string[]

  @OptionalDateTime()
  lt?: string

  @OptionalDateTime()
  lte?: string

  @OptionalDateTime()
  gt?: string

  @OptionalDateTime()
  gte?: string

  @OptionalNested(() => DateTimeFilter)
  not?: DateTimeFilter
}

/** The `q` parameter of the list and count endpoints; `where` is added per resource. */
export class SearchQuery {
  @OptionalString({ description: 'A case-insensitive search of the main text field (name, title or text)' })
  q?: string
}

/** The search and cursor pagination parameters of the list endpoints; `where` and `orderBy` are added per resource. */
export class PageQuery extends SearchQuery {
  @OptionalQueryInt({
    description: `The page size, after \`after\` (or from the start), between 1 and ${MAX_PAGE_SIZE} (25 by default). Not with \`last\` or \`before\`: a page goes one way`,
    minimum: 1,
    maximum: MAX_PAGE_SIZE
  })
  first?: number

  @OptionalQueryInt({ description: `The page size, before \`before\` (which it needs), between 1 and ${MAX_PAGE_SIZE}`, minimum: 1, maximum: MAX_PAGE_SIZE })
  last?: number

  @OptionalString({ description: "The page before this cursor (a previous page's pageInfo.startCursor)" })
  before?: string

  @OptionalString({ description: "The page after this cursor (a previous page's pageInfo.endCursor)" })
  after?: string
}

@ApiSchema({ name: 'PageInfo' })
export class PageInfo {
  @ApiProperty({ description: 'The cursor of the first record of the page' })
  startCursor: string

  @ApiProperty({ description: 'The cursor of the last record of the page' })
  endCursor: string

  @ApiProperty()
  hasNextPage: boolean

  @ApiProperty()
  hasPreviousPage: boolean
}

@ApiSchema({ name: 'Count' })
export class CountResponse {
  @ApiProperty({ type: 'integer' })
  count: number
}

@ApiSchema({ name: 'Error', description: 'The body of every error response' })
export class ErrorResponse {
  @ApiProperty({ type: 'integer', example: 400 })
  statusCode: number

  @ApiProperty({
    description: 'What went wrong, for programs',
    enum: [
      'BAD_REQUEST',
      'BAD_USER_INPUT',
      'CONFLICT',
      'FORBIDDEN',
      'INTERNAL_SERVER_ERROR',
      'METHOD_NOT_ALLOWED',
      'NOT_FOUND',
      'PAYLOAD_TOO_LARGE',
      'SERVICE_UNAVAILABLE',
      'TOO_MANY_REQUESTS',
      'UNAUTHENTICATED',
      'UNSUPPORTED_MEDIA_TYPE'
    ],
    enumName: 'ErrorCode'
  })
  code: string

  @ApiProperty({ description: 'What went wrong, for people: one message, or one per invalid field', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] })
  message: string | string[]

  @ApiPropertyOptional({ description: 'The id of the request, to quote when reporting an unexpected error' })
  requestId?: string
}
