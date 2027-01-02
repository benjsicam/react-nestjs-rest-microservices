import { and, not, or } from '@prisma/orm-postgres/orm-client'

import { OrderBy, Where } from '../commons/query-args.interface'
import { InvalidQueryError } from '../commons/query-args'
import { ERROR_MESSAGES } from '../commons/error-messages'
import { IField, ModelFields } from './model-fields'

/**
 * The SQL conditions of the `where` and `orderBy` inputs of the service's queries, which callers send as JSON.
 *
 * Their shape is part of the service's API: that of Prisma Client's inputs up to Prisma 7. Prisma 8 takes conditions
 * built in code instead, and nothing of a request may reach it unchecked, so they are translated here: only the
 * model's fields can be named, each with the filters of its type, and every value is a query parameter. Anything else
 * is an InvalidQueryError, which callers get as INVALID_ARGUMENT.
 */

/** A condition of Prisma's: what a `where` callback returns. Its type depends on the model, which is not known here. */
type Condition = any

/** What a `where` callback gets: the model's fields, and the SQL functions. */
type Fields = Record<string, any>
export type Functions = { raw: (strings: TemplateStringsArray, ...values: any[]) => { returns(codec: string): any } }

/** How deeply a `where` input may nest: each AND, OR, NOT and filter object is a level. */
export const MAX_DEPTH = 32

const COMPARISONS = ['equals', 'in', 'notIn', 'lt', 'lte', 'gt', 'gte', 'not']

/** The filters that each type of field takes. */
const OPERATORS: Record<IField['type'], ReadonlySet<string>> = {
  string: new Set([...COMPARISONS, 'contains', 'startsWith', 'endsWith', 'mode']),
  uuid: new Set(COMPARISONS),
  int: new Set(COMPARISONS),
  dateTime: new Set(COMPARISONS),
  boolean: new Set(['equals', 'not'])
}

const INT_MAX = 2 ** 31 - 1
const INT_MIN = -(2 ** 31)

const invalid = () => new InvalidQueryError(ERROR_MESSAGES.INVALID_QUERY)

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)

/** A value of a filter, of the field's type. */
function toValue({ type }: IField, value: unknown): string | number | boolean | Date {
  if (type === 'int' && Number.isInteger(value) && (value as number) >= INT_MIN && (value as number) <= INT_MAX) return value as number
  if (type === 'boolean' && typeof value === 'boolean') return value
  if ((type === 'string' || type === 'uuid') && typeof value === 'string') return value

  if (type === 'dateTime' && (typeof value === 'string' || value instanceof Date)) {
    const date = new Date(value)

    if (!Number.isNaN(date.getTime())) return date
  }

  throw invalid()
}

const escapeLike = (text: string): string => text.replace(/[\\%_]/g, '\\$&')

/** Builds the conditions on one field. */
class FieldFilter {
  constructor(
    private readonly column: any,
    private readonly field: IField,
    private readonly fns: Functions
  ) {}

  /** A filter object, a value (equals), or null (the field has no value). */
  condition(filter: unknown, depth: number, inherited = false): Condition {
    if (depth > MAX_DEPTH) throw invalid()
    if (!isObject(filter)) return this.equals(filter, false)

    const insensitive = this.insensitive(filter.mode, inherited)

    return and(
      ...Object.entries(filter)
        // An absent filter, as Prisma 7 took an undefined one
        .filter(([operator, operand]) => operand !== undefined && operator !== 'mode')
        .map(([operator, operand]) => this.operation(operator, operand, insensitive, depth))
    )
  }

  /** Whether a filter ignores case: the mode of a filter holds inside its `not`, unless that sets its own. */
  private insensitive(mode: unknown, inherited: boolean): boolean {
    if (mode === undefined) return inherited
    if (this.field.type !== 'string' || (mode !== 'insensitive' && mode !== 'default')) throw invalid()

    return mode === 'insensitive'
  }

  private operation(operator: string, operand: unknown, insensitive: boolean, depth: number): Condition {
    if (!OPERATORS[this.field.type].has(operator)) throw invalid()

    switch (operator) {
      case 'equals':
        return this.equals(operand, insensitive)
      case 'not':
        if (isObject(operand)) return not(this.condition(operand, depth + 1, insensitive))

        return operand === null ? this.column.isNotNull() : not(this.equals(operand, insensitive))
      case 'in':
        return this.in(operand, insensitive)
      case 'notIn':
        return not(this.in(operand, insensitive))
      case 'contains':
      case 'startsWith':
      case 'endsWith':
        return this.like(operator, operand, insensitive)
      default:
        return this.compare(operator, toValue(this.field, operand), insensitive)
    }
  }

  private equals(value: unknown, insensitive: boolean): Condition {
    if (value === null) return this.column.isNull()

    const operand = toValue(this.field, value)

    return insensitive ? this.fns.raw`lower(${this.column}) = lower(${operand})`.returns('pg/bool@1') : this.column.eq(operand)
  }

  private in(values: unknown, insensitive: boolean): Condition {
    if (!Array.isArray(values)) throw invalid()

    return insensitive ? or(...values.map((value) => this.equals(toValue(this.field, value), true))) : this.column.in(values.map((value) => toValue(this.field, value)))
  }

  private like(operator: string, text: unknown, insensitive: boolean): Condition {
    if (typeof text !== 'string') throw invalid()

    const pattern = `${operator === 'startsWith' ? '' : '%'}${escapeLike(text)}${operator === 'endsWith' ? '' : '%'}`

    return insensitive ? this.column.ilike(pattern) : this.column.like(pattern)
  }

  private compare(operator: string, value: string | number | boolean | Date, insensitive: boolean): Condition {
    if (!insensitive) return this.column[operator](value)

    const [column, operand] = [this.column, value]

    switch (operator) {
      case 'lt':
        return this.fns.raw`lower(${column}) < lower(${operand})`.returns('pg/bool@1')
      case 'lte':
        return this.fns.raw`lower(${column}) <= lower(${operand})`.returns('pg/bool@1')
      case 'gt':
        return this.fns.raw`lower(${column}) > lower(${operand})`.returns('pg/bool@1')
      default:
        return this.fns.raw`lower(${column}) >= lower(${operand})`.returns('pg/bool@1')
    }
  }
}

/** The `where` inputs of AND, OR or NOT: one object, or a list of them. */
function inputs(value: unknown): Where[] {
  const list = Array.isArray(value) ? value : [value]

  if (!list.every(isObject)) throw invalid()

  return list
}

/** The condition of a `where` input. An empty one matches every record. */
export function toCondition(where: Where, model: ModelFields, fields: Fields, fns: Functions, depth = 1): Condition {
  if (depth > MAX_DEPTH) throw invalid()

  const nested = (value: unknown): Condition[] => inputs(value).map((input) => toCondition(input, model, fields, fns, depth + 1))

  return and(
    ...Object.entries(where)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => {
        if (key === 'AND') return and(...nested(value))
        if (key === 'OR') return or(...nested(value))
        // Every condition must be false
        if (key === 'NOT') return and(...nested(value).map((condition) => not(condition)))

        const field = model.get(key)

        if (!field) throw invalid()

        return new FieldFilter(fields[key], field, fns).condition(value, depth + 1)
      })
  )
}

/** One field to sort by. */
export interface IOrder {
  field: string
  descending: boolean
}

/** The fields to sort by, in order: one field for each `orderBy` object, as the order of an object's keys says nothing. */
export function toOrder(orderBy: OrderBy[], model: ModelFields): IOrder[] {
  return orderBy.map((order) => {
    const [[field, direction], ...others] = Object.entries(order).concat([['', undefined]])

    if (others.length !== 1 || !model.has(field) || (direction !== 'asc' && direction !== 'desc')) throw invalid()

    return { field, descending: direction === 'desc' }
  })
}

/** The opposite order, which pages backward. */
export const reversed = (order: IOrder[]): IOrder[] => order.map(({ field, descending }) => ({ field, descending: !descending }))

/** The records that sort after a given one: equal to it on the first fields, and beyond it on the next. */
export function sortsAfter(record: Record<string, any>, order: IOrder[], model: ModelFields, fields: Fields): Condition {
  return or(...order.map((last, index) => and(...order.slice(0, index).map(({ field }) => sameAs(fields[field], record[field])), beyond(fields[last.field], record[last.field], last.descending, model.get(last.field)))))
}

const sameAs = (column: any, value: unknown): Condition => (value === null ? column.isNull() : column.eq(value))

/** PostgreSQL sorts records without a value last, and first in descending order. */
function beyond(column: any, value: unknown, descending: boolean, { nullable }: IField): Condition {
  if (value === null) return descending ? column.isNotNull() : or()
  if (descending) return column.lt(value)

  return nullable ? or(column.gt(value), column.isNull()) : column.gt(value)
}
