import { ApiProperty, ApiPropertyOptional, ApiSchema } from '@nestjs/swagger'

import { PageInfo } from '../commons/commons.dto'
import { Comment } from '../comments/comment.model'
import { Post } from '../posts/post.model'
import { PublicUser } from '../users/user.model'
import { SearchType } from './search.inputs'

@ApiSchema({ name: 'HighlightPart', description: "A part of a field's text, which the query matched or not" })
export class HighlightPart {
  @ApiProperty()
  text: string

  @ApiProperty({ description: 'Whether the query matched this part' })
  match: boolean
}

@ApiSchema({ name: 'Highlight', description: 'The text of a field around what the query matched: a title or name whole, a body or comment cut to about 160 characters' })
export class Highlight {
  @ApiProperty({ enum: ['title', 'body', 'text', 'name'] })
  field: string

  @ApiProperty({ type: () => [HighlightPart] })
  parts: HighlightPart[]
}

@ApiSchema({ name: 'SearchResult', description: 'A record the search found, with what of it matched' })
export class SearchResult {
  @ApiProperty({ enum: SearchType, enumName: 'SearchType' })
  type: SearchType

  @ApiProperty({ type: 'number', format: 'float', description: 'How well the record matches the query' })
  score: number

  @ApiProperty({ description: 'The after of the results that follow this one' })
  cursor: string

  @ApiProperty({ type: () => [Highlight] })
  highlights: Highlight[]

  @ApiPropertyOptional({ type: () => Post, description: 'The post, with its author, when type is post' })
  post?: Post

  @ApiPropertyOptional({ type: () => Comment, description: 'The comment, with its author and its post, when type is comment' })
  comment?: Comment

  @ApiPropertyOptional({ type: () => PublicUser, description: 'The user, when type is user' })
  user?: PublicUser
}

@ApiSchema({ name: 'SearchPage', description: 'A page of search results' })
export class SearchPage {
  @ApiProperty({ type: () => [SearchResult] })
  data: SearchResult[]

  @ApiProperty({ type: () => PageInfo })
  pageInfo: PageInfo

  @ApiProperty({ type: 'integer', description: 'How many records the query finds in all' })
  totalCount: number
}
