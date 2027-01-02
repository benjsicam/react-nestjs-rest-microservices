import { OrderBy, Where } from '../commons/query-args.interface'
import { ERROR_MESSAGES } from '../commons/error-messages'
import { InvalidQueryError } from '../commons/query-args'
import { Functions, reversed, sortsAfter, toCondition, toOrder } from './conditions'
import { ModelFields } from './model-fields'

export interface IFindRecordsArgs {
  where?: Where
  /** The fields to read: all of them by default. */
  select?: Record<string, true>
  /** The fields to leave out, when `select` names none. */
  omit?: Record<string, true>
  orderBy?: OrderBy[]
  take?: number
  /** The id of the record after which, or before which, the page is, in the order of `orderBy`, which must end with a unique field. */
  after?: string
  before?: string
}

/**
 * The records of a model: Prisma's ORM for the queries of the service, whose `where` and `orderBy` are data (see
 * conditions.ts). What needs more than these uses the ORM itself (see PrismaService).
 */
export class RecordStore<T extends { id: string }> {
  /** @param collection the model's collection in Prisma's ORM, whose type depends on the model: db.orm.public.Comment */
  constructor(
    private readonly collection: any,
    private readonly fields: ModelFields
  ) {}

  async findMany({ where, select, omit, orderBy = [], take, after, before }: IFindRecordsArgs = {}): Promise<T[]> {
    const order = before ? reversed(toOrder(orderBy, this.fields)) : toOrder(orderBy, this.fields)
    let query = this.select(this.matching(where), select, omit)

    if (after || before) {
      const cursor = await this.collection
        .where({ id: after || before })
        .select(...order.map(({ field }) => field))
        .first()

      // The record was deleted: nothing says where the page starts
      if (!cursor) return []

      query = query.where((fields: any) => sortsAfter(cursor, order, this.fields, fields))
    }

    if (order.length > 0)
      query = query.orderBy(
        order.map(
          ({ field, descending }) =>
            (fields: any) =>
              descending ? fields[field].desc() : fields[field].asc()
        )
      )
    if (take !== undefined) query = query.limit(take)

    const records: T[] = await query.all()

    return before ? records.reverse() : records
  }

  async findUnique(id: string, { select, omit }: Pick<IFindRecordsArgs, 'select' | 'omit'> = {}): Promise<T | null> {
    return this.select(this.collection.where({ id }), select, omit).first()
  }

  async findFirst({ where, select, omit }: Pick<IFindRecordsArgs, 'where' | 'select' | 'omit'> = {}): Promise<T | null> {
    return this.select(this.matching(where), select, omit).first()
  }

  async count({ where }: { where?: Where } = {}): Promise<number> {
    const { total } = await this.matching(where).aggregate((aggregate: any) => ({ total: aggregate.count() }))

    return total
  }

  async create(data: Record<string, unknown>): Promise<T> {
    return this.collection.create(data)
  }

  /** Changes a record and increments its version. Null when there is no such record. */
  async update(id: string, data: Record<string, unknown>): Promise<T | null> {
    return this.collection.where({ id }).updateFirst((fields: any, { fns }: { fns: Functions }) => ({ ...data, version: fns.raw`${fields.version} + 1`.returns('pg/int4@1') }))
  }

  /** Changes every record that matches, and returns how many did. Their versions stay as they are. */
  async updateMany({ where, data }: { where: Where; data: Record<string, unknown> }): Promise<number> {
    return this.matching(where).updateAndCount(data)
  }

  /** Deletes every record that matches, and returns how many did. */
  async deleteMany({ where }: { where: Where }): Promise<number> {
    return this.matching(where).deleteAndCount()
  }

  private matching(where: Where = {}): any {
    return this.collection.where((fields: any, { fns }: { fns: Functions }) => toCondition(where, this.fields, fields, fns))
  }

  private select(query: any, select?: Record<string, true>, omit?: Record<string, true>): any {
    if (select) {
      const fields = Object.keys(select)

      if (!fields.every((field) => this.fields.has(field))) throw new InvalidQueryError(ERROR_MESSAGES.INVALID_QUERY)

      return query.select(...fields)
    }

    if (omit) return query.select(...[...this.fields.keys()].filter((field) => !(field in omit)))

    return query
  }
}
