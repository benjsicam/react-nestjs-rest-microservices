import { ApiProperty, ApiPropertyOptional, ApiSchema } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsEnum, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator'

import { LIMITS } from '../commons/limits.constants'
import { DateTimeFilter, IntFilter, PageQuery, SearchQuery, SortOrder, StringFilter, UuidFilter } from '../commons/commons.dto'
import { JsonQueryParam, OptionalEnum, OptionalNested, toList } from '../commons/decorators'

/** The related records a comment can embed. */
export enum CommentExpand {
  author = 'author',
  post = 'post'
}

/** The API's names of comment fields that comments-svc names otherwise. */
export const COMMENT_FIELD_NAMES = { authorId: 'author', postId: 'post' }

@ApiSchema({ name: 'CreateCommentInput' })
export class CreateCommentInput {
  @ApiProperty({ minLength: 1, maxLength: LIMITS.COMMENT_MAX_LENGTH })
  @IsString()
  @MinLength(1)
  @MaxLength(LIMITS.COMMENT_MAX_LENGTH)
  text: string

  @ApiProperty({ format: 'uuid', description: 'The post to comment on' })
  @IsUUID('all')
  postId: string
}

@ApiSchema({ name: 'UpdateCommentInput' })
export class UpdateCommentInput {
  @ApiPropertyOptional({ minLength: 1, maxLength: LIMITS.COMMENT_MAX_LENGTH })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(LIMITS.COMMENT_MAX_LENGTH)
  text?: string
}

@ApiSchema({ name: 'CommentWhereInput' })
export class CommentWhereInput {
  @OptionalNested(() => CommentWhereInput, {}, true)
  AND?: CommentWhereInput[]

  @OptionalNested(() => CommentWhereInput, {}, true)
  OR?: CommentWhereInput[]

  @OptionalNested(() => CommentWhereInput, {}, true)
  NOT?: CommentWhereInput[]

  @OptionalNested(() => UuidFilter)
  id?: UuidFilter

  @OptionalNested(() => StringFilter)
  text?: StringFilter

  @OptionalNested(() => UuidFilter)
  authorId?: UuidFilter

  @OptionalNested(() => UuidFilter)
  postId?: UuidFilter

  @OptionalNested(() => DateTimeFilter)
  createdAt?: DateTimeFilter

  @OptionalNested(() => DateTimeFilter)
  updatedAt?: DateTimeFilter

  @OptionalNested(() => IntFilter)
  version?: IntFilter
}

@ApiSchema({ name: 'CommentOrderByInput' })
export class CommentOrderByInput {
  @OptionalEnum(SortOrder, 'SortOrder')
  id?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  text?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  authorId?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  postId?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  createdAt?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  updatedAt?: SortOrder

  @OptionalEnum(SortOrder, 'SortOrder')
  version?: SortOrder
}

/** The `expand` parameter of the endpoints that answer comments. */
export class CommentExpandQuery {
  @ApiPropertyOptional({ enum: CommentExpand, enumName: 'CommentExpand', isArray: true, description: 'Related records to embed in each comment' })
  @IsOptional()
  @Transform(toList)
  @IsEnum(CommentExpand, { each: true })
  expand?: CommentExpand[]
}

/** The parameters of the comment lists: where and orderBy are JSON (see ApiCommentsQuery for their OpenAPI description). */
export class CommentsQuery extends PageQuery {
  @JsonQueryParam('where', () => CommentWhereInput)
  where?: CommentWhereInput

  @JsonQueryParam('orderBy', () => CommentOrderByInput, true)
  orderBy?: CommentOrderByInput[]

  @ApiPropertyOptional({ enum: CommentExpand, enumName: 'CommentExpand', isArray: true, description: 'Related records to embed in each comment' })
  @IsOptional()
  @Transform(toList)
  @IsEnum(CommentExpand, { each: true })
  expand?: CommentExpand[]
}

export class CommentCountQuery extends SearchQuery {
  @JsonQueryParam('where', () => CommentWhereInput)
  where?: CommentWhereInput
}
