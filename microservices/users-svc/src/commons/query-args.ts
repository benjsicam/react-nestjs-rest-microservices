import { isEmpty } from 'lodash'

import { IQuery } from './commons.interface'
import { IFindManyArgs, OrderBy } from './query-args.interface'
import { ERROR_MESSAGES } from './error-messages'

/**
 * Turns the `commons.Query` message into query arguments.
 *
 * `where` and `orderBy` arrive as JSON. They are only checked for shape here:
 * the fields and filters are checked as they become SQL conditions (see
 * prisma/conditions.ts).
 */

export class InvalidQueryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = InvalidQueryError.name
  }
}

const isPlainObject = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value)

function parseJson(argument: string, json?: string): unknown {
  if (isEmpty(json)) return undefined

  try {
    return JSON.parse(json)
  } catch {
    throw new InvalidQueryError(ERROR_MESSAGES.INVALID_JSON(argument))
  }
}

/**
 * Parses a JSON-encoded `where` input.
 */
export function toWhere(json?: string): Record<string, any> | undefined {
  const where = parseJson('where', json)

  if (where === undefined) return undefined

  if (!isPlainObject(where)) throw new InvalidQueryError(ERROR_MESSAGES.INVALID_WHERE)

  return where
}

/**
 * Parses a JSON-encoded `orderBy` input: one `{ field: 'asc' | 'desc' }` object or a list of them.
 */
export function toOrderBy(json?: string): OrderBy[] | undefined {
  const orderBy = parseJson('orderBy', json)

  if (orderBy === undefined) return undefined

  const list = Array.isArray(orderBy) ? orderBy : [orderBy]

  if (!list.every(isPlainObject)) throw new InvalidQueryError(ERROR_MESSAGES.INVALID_ORDER_BY)

  return list
}

/**
 * Builds a `select` from a list of field names.
 */
export function toSelect(fields?: string[]): Record<string, true> | undefined {
  if (isEmpty(fields)) return undefined

  return Object.fromEntries(fields.map((field) => [field, true]))
}

/**
 * The arguments of a `findMany` call from the `commons.Query` message, leaving out the empty ones.
 */
export function toFindManyArgs(query: IQuery = {}): IFindManyArgs {
  return {
    select: toSelect(query.select),
    where: toWhere(query.where),
    orderBy: toOrderBy(query.orderBy),
    take: query.take,
    before: query.before || undefined,
    after: query.after || undefined
  }
}

/**
 * Guards `deleteMany`: without a filter it would delete every record.
 */
export function requireWhere<Where extends Record<string, any>>(where: Where | undefined): Where {
  if (isEmpty(where)) throw new InvalidQueryError(ERROR_MESSAGES.WHERE_REQUIRED)

  return where
}
