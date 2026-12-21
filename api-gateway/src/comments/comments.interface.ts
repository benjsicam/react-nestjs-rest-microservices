import { Observable } from 'rxjs'
import { Metadata } from '@grpc/grpc-js'

import { IConnection, IId, IQuery, ICount } from '../commons/commons.interface'
import { CommentRecord } from './comment.model'
import { CommentDto } from './comment.dto'

interface IUpdateCommentInput {
  id: string
  data: CommentDto
}

/** Whether a post is a draft, and who wrote it, for every comment on it. */
export interface IPostVisibility {
  post: string
  draft: boolean
  author: string
}

export interface ICommentsService {
  findMany(query: IQuery, metadata?: Metadata): Observable<IConnection<CommentRecord>>
  findUnique(id: IId, metadata?: Metadata): Observable<CommentRecord>
  findFirst(query: IQuery, metadata?: Metadata): Observable<CommentRecord>
  count(query: IQuery, metadata?: Metadata): Observable<ICount>
  create(input: CommentDto, metadata?: Metadata): Observable<CommentRecord>
  update(input: IUpdateCommentInput, metadata?: Metadata): Observable<CommentRecord>
  deleteMany(query: IQuery, metadata?: Metadata): Observable<ICount>
  setPostVisibility(visibility: IPostVisibility, metadata?: Metadata): Observable<ICount>
}
