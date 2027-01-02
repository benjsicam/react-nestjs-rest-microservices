export type SortOrder = 'asc' | 'desc'

export type OrderBy = Record<string, SortOrder>

/** Filters by field, and AND, OR and NOT of others: what they may be is in prisma/conditions.ts. */
export type Where = Record<string, any>

export interface IWhereArgs {
  where?: Where
}

export interface IFindFirstArgs extends IWhereArgs {
  select?: Record<string, true>
}

/**
 * Arguments for a Relay-style page of records: `where`, `select` and `orderBy`,
 * plus the page size and the cursor to page after or before.
 */
export interface IFindManyArgs extends IFindFirstArgs {
  orderBy?: OrderBy[]
  take?: number
  before?: string
  after?: string
}
