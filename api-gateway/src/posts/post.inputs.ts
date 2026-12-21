import { ApiProperty, ApiPropertyOptional, ApiSchema } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsBoolean, IsEnum, IsOptional, IsString, MaxLength, MinLength } from 'class-validator'

import { LIMITS } from '../commons/limits.constants'
import { BoolFilter, DateTimeFilter, IntFilter, PageQuery, SearchQuery, SortOrder, StringFilter, UuidFilter } from '../commons/commons.dto'
import { JsonQueryParam, OptionalEnum, OptionalNested, toList } from '../commons/decorators'

/** The related records a post can embed. */
export enum PostExpand {
  author = 'author'
}

/** The API's names of post fields that posts-svc names otherwise. */
export const POST_FIELD_NAMES = { authorId: 'author' }

@ApiSchema({ name: 'CreatePostInput' })
export class CreatePostInput {
  @ApiProperty({ minLength: 1, maxLength: LIMITS.TITLE_MAX_LENGTH })
  @IsString()
  @MinLength(1)
  @MaxLength(LIMITS.TITLE_MAX_LENGTH)
  title: string

  @ApiProperty({ maxLength: LIMITS.BODY_MAX_LENGTH })
  @IsString()
  @MaxLength(LIMITS.BODY_MAX_LENGTH)
  body: string

  @ApiProperty()
  @IsBoolean()
  published: boolean
}

@ApiSchema({ name: 'UpdatePostInput' })
export class UpdatePostInput {
  @ApiPropertyOptional({ minLength: 1, maxLength: LIMITS.TITLE_MAX_LENGTH })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(LIMITS.TITLE_MAX_LENGTH)
  title?: string

  @ApiPropertyOptional({ maxLength: LIMITS.BODY_MAX_LENGTH })
  @IsOptional()
  @IsString()
  @MaxLength(LIMITS.BODY_MAX_LENGTH)
  body?: string

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  published?: boolean
}

@ApiSchema({ name: 'PostWhereInput' })
export class PostWhereInput {
  @OptionalNested(() => PostWhereInput, {}, true)
  AND?: PostWhereInput[]

  @OptionalNested(() => PostWhereInput, {}, true)
  OR?: PostWhereInput[]

  @OptionalNested(() => PostWhereInput, {}, true)
  NOT?: PostWhereInput[]

  @OptionalNested(() => UuidFilter)
  id?: UuidFilter

  @OptionalNested(() => StringFilter)
  title?: StringFilter

  @OptionalNested(() => StringFilter)
  body?: StringFilter

  @OptionalNested(() => BoolFilter)
  published?: BoolFilter

  @OptionalNested(() => UuidFilter)
  authorId?: UuidFilter

  @OptionalNested(() => DateTimeFilter)
  createdAt?: DateTimeFilter

  @OptionalNested(() => DateTimeFilter)
  updatedAt?: DateTimeFilter

  @OptionalNested(() => IntFilter)
  version?: IntFilter
}

@ApiSchema({ name: 'PostOrderByInput' })
export class PostOrderByInput {
  @OptionalEnum(SortOrder, 'SortOrder')
  id?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  title?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  body?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  published?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  authorId?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  createdAt?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  updatedAt?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  version?: SortOrder
}

/** The `expand` parameter of the endpoints that answer posts. */
export class PostExpandQuery {
  @ApiPropertyOptional({ enum: PostExpand, enumName: 'PostExpand', isArray: true, description: 'Related records to embed in each post' })
  @IsOptional()
  @Transform(toList)
  @IsEnum(PostExpand, { each: true })
  expand?: PostExpand[]
}

/** The parameters of the post lists: where and orderBy are JSON (see ApiPostsQuery for their OpenAPI description). */
export class PostsQuery extends PageQuery {
  @JsonQueryParam('where', () => PostWhereInput)
  where?: PostWhereInput

  @JsonQueryParam('orderBy', () => PostOrderByInput, true)
  orderBy?: PostOrderByInput[]

  @ApiPropertyOptional({ enum: PostExpand, enumName: 'PostExpand', isArray: true, description: 'Related records to embed in each post' })
  @IsOptional()
  @Transform(toList)
  @IsEnum(PostExpand, { each: true })
  expand?: PostExpand[]
}

export class PostCountQuery extends SearchQuery {
  @JsonQueryParam('where', () => PostWhereInput)
  where?: PostWhereInput
}
