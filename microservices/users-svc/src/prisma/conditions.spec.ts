import { describe, expect, it } from 'vitest'

import { InvalidQueryError } from '../commons/query-args'
import { OrderBy, Where } from '../commons/query-args.interface'
import { fakePool } from '../testing/database'
import { createClient } from './client'
import { Functions, MAX_DEPTH, reversed, sortsAfter, toCondition, toOrder } from './conditions'
import { ModelFields } from './model-fields'

const model: ModelFields = new Map([
  ['id', { type: 'uuid', nullable: false }],
  ['name', { type: 'string', nullable: true }],
  ['version', { type: 'int', nullable: false }],
  ['createdAt', { type: 'dateTime', nullable: false }]
])

const client = createClient(fakePool().pool)

/** The SQL of a condition on users, without the table's name, and its parameters. */
const sqlOf = (condition: (fields: any, fns: Functions) => any) => {
  const { sql, params } = client.toSql(
    client.orm.public.User.select('id')
      .where((fields, { fns }) => condition(fields, fns as unknown as Functions))
      .prepared.all().plan
  )

  return [sql.split(' WHERE ')[1].replaceAll('"users".', '').replaceAll('"', ''), ...params]
}

const whereSql = (where: Where) => sqlOf((fields, fns) => toCondition(where, model, fields, fns))

const withoutParentheses = (sql: unknown) => String(sql).replaceAll(/[()]/g, '')

/** AND objects, `levels` deep around a condition. */
const nested = (levels: number): Where => (levels === 0 ? { version: 1 } : { AND: nested(levels - 1) })

describe('toCondition', () => {
  it.each<[string, Where, unknown[]]>([
    ['an empty input', {}, ['TRUE']],
    ['a value', { version: 1 }, ['version = $1', 1]],
    ['no value', { name: null }, ['name IS NULL']],
    ['equals', { name: { equals: 'a' } }, ['name = $1', 'a']],
    ['in', { version: { in: [1, 2] } }, ['version IN ($1, $2)', 1, 2]],
    ['in an empty list', { version: { in: [] } }, ['FALSE']],
    ['notIn', { version: { notIn: [1] } }, ['NOT (version IN ($1))', 1]],
    ['comparisons', { version: { gt: 1, lte: 5 } }, ['version > $1 AND version <= $2', 1, 5]],
    ['a date', { createdAt: { lt: '2026-01-01T00:00:00Z' } }, ['created_at < $1', new Date('2026-01-01T00:00:00Z')]],
    ['contains, with what LIKE reads as patterns escaped', { name: { contains: '50%_\\' } }, ['name LIKE $1', '%50\\%\\_\\\\%']],
    ['startsWith', { name: { startsWith: 'a' } }, ['name LIKE $1', 'a%']],
    ['endsWith, ignoring case', { name: { endsWith: 'a', mode: 'insensitive' } }, ['name ILIKE $1', '%a']],
    ['equals, ignoring case', { name: { equals: 'a', mode: 'insensitive' } }, ['lower(name) = lower($1)', 'a']],
    ['in, ignoring case', { name: { in: ['a', 'b'], mode: 'insensitive' } }, ['lower(name) = lower($1) OR lower(name) = lower($2)', 'a', 'b']],
    ['lt, ignoring case', { name: { lt: 'a', mode: 'insensitive' } }, ['lower(name) < lower($1)', 'a']],
    ['lte, ignoring case', { name: { lte: 'a', mode: 'insensitive' } }, ['lower(name) <= lower($1)', 'a']],
    ['gt, ignoring case', { name: { gt: 'a', mode: 'insensitive' } }, ['lower(name) > lower($1)', 'a']],
    ['gte, ignoring case', { name: { gte: 'a', mode: 'insensitive' } }, ['lower(name) >= lower($1)', 'a']],
    ['the default mode', { name: { contains: 'a', mode: 'default' } }, ['name LIKE $1', '%a%']],
    ['not a value', { version: { not: 1 } }, ['NOT (version = $1)', 1]],
    ['not null', { name: { not: null } }, ['name IS NOT NULL']],
    ['not a filter, in the mode of the filter around it', { name: { mode: 'insensitive', not: { contains: 'a' } } }, ['NOT (name ILIKE $1)', '%a%']],
    ['not a filter, in a mode of its own', { name: { mode: 'insensitive', not: { contains: 'a', mode: 'default' } } }, ['NOT (name LIKE $1)', '%a%']],
    ['AND', { AND: [{ version: 1 }, { name: 'a' }] }, ['version = $1 AND name = $2', 1, 'a']],
    ['OR', { OR: [{ version: 1 }, { version: 2 }] }, ['version = $1 OR version = $2', 1, 2]],
    ['OR of nothing', { OR: [] }, ['FALSE']],
    ['NOT, of which every condition is false', { NOT: [{ version: 1 }, { version: 2 }] }, ['NOT (version = $1) AND NOT (version = $2)', 1, 2]],
    ['an undefined filter, as if it were not there', { version: undefined, name: { equals: undefined, contains: 'a' } }, ['name LIKE $1', '%a%']]
  ])('translates %s', (_, where, [sql, ...params]) => {
    const [actual, ...values] = whereSql(where)

    // Which parentheses matter, and are tested, where operators mix: see the next test
    expect(withoutParentheses(actual)).toBe(withoutParentheses(sql))
    expect(values).toEqual(params)
  })

  it('keeps the conditions of each object together', () => {
    expect(whereSql({ version: 1, OR: [{ name: 'a', id: 'x' }, { name: null }] })[0]).toBe('(version = $1 AND ((name = $2 AND id = $3::uuid) OR (name IS NULL)))')
  })

  it.each<[string, Where]>([
    ['an unknown field', { secret: 'x' }],
    ['a field that every object inherits', { constructor: 'x' }],
    ['an unknown filter', { name: { search: 'x' } }],
    ['a filter of another type', { version: { contains: 1 } }],
    ['the mode of a field without case', { id: { mode: 'insensitive', equals: 'a' } }],
    ['an unknown mode', { name: { mode: 'x' } }],
    ['a value of another type', { version: '1' }],
    ['an integer out of range', { version: 2 ** 31 }],
    ['a fraction', { version: 1.5 }],
    ['an invalid date', { createdAt: 'yesterday' }],
    ['a list as a value', { name: ['a'] }],
    ['in without a list', { name: { in: 'a' } }],
    ['null in a list', { name: { in: [null] } }],
    ['contains without text', { name: { contains: 1 } }],
    ['AND of something else', { AND: ['x'] }]
  ])('refuses %s', (_, where) => {
    expect(() => whereSql(where)).toThrow(InvalidQueryError)
  })

  it('refuses an input nested too deeply, and takes one just below', () => {
    expect(whereSql(nested(MAX_DEPTH - 2))[1]).toBe(1)
    expect(() => whereSql(nested(MAX_DEPTH))).toThrow(InvalidQueryError)
    expect(() => whereSql(nested(MAX_DEPTH - 1))).toThrow(InvalidQueryError)
  })
})

describe('toOrder', () => {
  it('reads the fields and their directions, in order', () => {
    expect(toOrder([{ createdAt: 'desc' }, { id: 'asc' }], model)).toEqual([
      { field: 'createdAt', descending: true },
      { field: 'id', descending: false }
    ])
  })

  it.each([[{}], [{ id: 'asc', name: 'asc' }], [{ id: 'up' }], [{ secret: 'asc' }], [{ constructor: 'asc' }]])('refuses %o', (orderBy) => {
    expect(() => toOrder([orderBy as unknown as OrderBy], model)).toThrow(InvalidQueryError)
  })
})

describe('sortsAfter', () => {
  const id = { field: 'id', descending: false }
  const after = (record: Record<string, unknown>, ...order: { field: string; descending: boolean }[]) => sqlOf((fields) => sortsAfter(record, order, model, fields))

  it('compares the first field, then the next among equals', () => {
    expect(after({ version: 3, id: 'x' }, { field: 'version', descending: true }, id)).toEqual(['((version < $1) OR (version = $2 AND id > $3::uuid))', 3, 3, 'x'])
  })

  it('takes the records without a value as last, and first in descending order', () => {
    expect(after({ name: 'a', id: 'x' }, { field: 'name', descending: false }, id)[0]).toBe('(((name > $1 OR name IS NULL)) OR (name = $2 AND id > $3::uuid))')
    expect(after({ name: null, id: 'x' }, { field: 'name', descending: false }, id)[0]).toBe('((FALSE) OR (name IS NULL AND id > $1::uuid))')
    expect(after({ name: null, id: 'x' }, { field: 'name', descending: true }, id)[0]).toBe('((name IS NOT NULL) OR (name IS NULL AND id > $1::uuid))')
  })
})

describe('reversed', () => {
  it('turns every direction around', () => {
    expect(reversed([{ field: 'id', descending: false }])).toEqual([{ field: 'id', descending: true }])
  })
})
