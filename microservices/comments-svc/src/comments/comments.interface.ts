import { IConnection } from '../commons/cursor-pagination.interface'
import { IFindFirstArgs, IFindManyArgs, IWhereArgs } from '../commons/query-args.interface'
import { CommentDto } from './comment.dto'

export interface ICommentUpdateInput {
  id: string
  data: CommentDto
}

/** Whether a post is a draft, and who wrote it: the visibility of every comment on it. */
export interface IPostVisibility {
  post: string
  draft: boolean
  author: string
}

export interface ICommentsService {
  findMany(args?: IFindManyArgs): Promise<IConnection<CommentDto>>
  findUnique(id: string): Promise<CommentDto | null>
  findFirst(args?: IFindFirstArgs): Promise<CommentDto | null>
  count(args?: IWhereArgs): Promise<number>
  create(comment: CommentDto): Promise<CommentDto>
  update(id: string, comment: CommentDto): Promise<CommentDto>
  deleteMany(args: IWhereArgs): Promise<number>
  setPostVisibility(visibility: IPostVisibility): Promise<number>
}
