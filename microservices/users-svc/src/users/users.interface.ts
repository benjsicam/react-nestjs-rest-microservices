import { IConnection } from '../commons/cursor-pagination.interface'
import { IFindFirstArgs, IFindManyArgs, IWhereArgs } from '../commons/query-args.interface'
import { UserDto } from './user.dto'

export interface IUsersService {
  findMany(args?: IFindManyArgs): Promise<IConnection<UserDto>>
  findUnique(id: string): Promise<UserDto | null>
  findFirst(args?: IFindFirstArgs): Promise<UserDto | null>
  count(args?: IWhereArgs): Promise<number>
  create(user: UserDto): Promise<UserDto>
  update(id: string, user: UserDto): Promise<UserDto>
  deleteMany(args: IWhereArgs): Promise<number>
}
