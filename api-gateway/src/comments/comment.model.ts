import { ApiProperty, ApiPropertyOptional, ApiSchema } from '@nestjs/swagger'

import { PageInfo } from '../commons/commons.dto'
import { Post } from '../posts/post.model'
import { PublicUser } from '../users/user.model'

/** A comment as the comments service returns it: `author` and `post` are ids. */
export interface CommentRecord {
  id: string
  text: string
  author: string
  post: string
  createdAt: string
  updatedAt: string
  version: number
  /** Whether the post is a draft (left out when false): only the post's author may then read the comment. */
  postDraft?: boolean
  /** The post's author. */
  postAuthor?: string
}

@ApiSchema({ name: 'Comment' })
export class Comment {
  @ApiProperty({ format: 'uuid' })
  id: string

  @ApiProperty()
  text: string

  @ApiProperty({ format: 'uuid' })
  authorId: string

  @ApiPropertyOptional({ type: () => PublicUser, description: 'The author, with `expand=author`' })
  author?: PublicUser

  @ApiProperty({ format: 'uuid' })
  postId: string

  @ApiPropertyOptional({ type: () => Post, description: 'The post, with `expand=post`' })
  post?: Post

  @ApiProperty({ format: 'date-time' })
  createdAt: string

  @ApiProperty({ format: 'date-time' })
  updatedAt: string

  @ApiProperty({ type: 'integer' })
  version: number
}

@ApiSchema({ name: 'CommentsPage' })
export class CommentsPage {
  @ApiProperty({ type: () => [Comment] })
  data: Comment[]

  @ApiProperty({ type: () => PageInfo })
  pageInfo: PageInfo
}

/** A comment of the comments service, as the API shows it, with its author and post when they were expanded. */
export const toComment = ({ id, text, author, post, createdAt, updatedAt, version }: CommentRecord, expanded: { author?: PublicUser; post?: Post } = {}): Comment => ({
  id,
  text,
  authorId: author,
  postId: post,
  ...expanded,
  createdAt,
  updatedAt,
  version
})
