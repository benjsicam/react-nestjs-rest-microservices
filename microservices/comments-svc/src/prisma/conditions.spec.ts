import { describe, expect, it } from 'vitest'

import { InvalidQueryError } from '../commons/query-args'
import { OrderBy, Where } from '../commons/query-args.interface'
import { fakePool } from '../testing/database'
import { createClient } from './client'
import { Functions, MAX_DEPTH, reversed, sortsAfter, toCondition, toOrder } from './conditions'
import { ModelFields } from './model-fields'

const model: ModelFields = new Map([
  ['id', { type: 'uuid', nullable: false }],
  ['text', { type: 'string', nullable: true }],
  ['version', { type: 'int', nullable: false }],
  ['postDraft', { type: 'boolean', nullable: false }],
  ['createdAt', { type: 'dateTime', nullable: false }]
])

const client = createClient(fakePool().pool)

/** The SQL of a condition on comments, without the table's name, and its parameters. */
const sqlOf = (condition: (fields: any, fns: Functions) => any) => {
  const { sql, params } = client.toSql(
    client.orm.public.Comment.select('id')
      .where((fields, { fns }) => condition(fields, fns as unknown as Functions))
      .prepared.all().plan
  )

  return [sql.split(' WHERE ')[1].replaceAll('"comments".', '').replaceAll('"', ''), ...params]
}

const whereSql = (where: Where) => sqlOf((fields, fns) => toCondition(where, model, fields, fns))

const withoutParentheses = (sql: unknown) => String(sql).replaceAll(/[()]/g, '')

/** AND objects, `levels` deep around a condition. */
const nested = (levels: number): Where => (levels === 0 ? { version: 1 } : { AND: nested(levels - 1) })

describe('toCondition', () => {
  it.each<[string, Where, unknown[]]>([
    ['an empty input', {}, ['TRUE']],
    ['a value', { version: 1 }, ['version = $1', 1]],
    ['no value', { text: null }, ['text IS NULL']],
    ['equals', { text: { equals: 'a' } }, ['text = $1', 'a']],
    ['in', { version: { in: [1, 2] } }, ['version IN ($1, $2)', 1, 2]],
    ['in an empty list', { version: { in: [] } }, ['FALSE']],
    ['notIn', { version: { notIn: [1] } }, ['NOT (version IN ($1))', 1]],
    ['comparisons', { version: { gt: 1, lte: 5 } }, ['version > $1 AND version <= $2', 1, 5]],
    ['a boolean', { postDraft: false }, ['post_draft = $1', false]],
    ['a date', { createdAt: { lt: '2026-01-01T00:00:00Z' } }, ['created_at < $1', new Date('2026-01-01T00:00:00Z')]],
    ['contains, with what LIKE reads as patterns escaped', { text: { contains: '50%_\\' } }, ['text LIKE $1', '%50\\%\\_\\\\%']],
    ['startsWith', { text: { startsWith: 'a' } }, ['text LIKE $1', 'a%']],
    ['endsWith, ignoring case', { text: { endsWith: 'a', mode: 'insensitive' } }, ['text ILIKE $1', '%a']],
    ['equals, ignoring case', { text: { equals: 'a', mode: 'insensitive' } }, ['lower(text) = lower($1)', 'a']],
    ['in, ignoring case', { text: { in: ['a', 'b'], mode: 'insensitive' } }, ['lower(text) = lower($1) OR lower(text) = lower($2)', 'a', 'b']],
    ['lt, ignoring case', { text: { lt: 'a', mode: 'insensitive' } }, ['lower(text) < lower($1)', 'a']],
    ['lte, ignoring case', { text: { lte: 'a', mode: 'insensitive' } }, ['lower(text) <= lower($1)', 'a']],
    ['gt, ignoring case', { text: { gt: 'a', mode: 'insensitive' } }, ['lower(text) > lower($1)', 'a']],
    ['gte, ignoring case', { text: { gte: 'a', mode: 'insensitive' } }, ['lower(text) >= lower($1)', 'a']],
    ['the default mode', { text: { contains: 'a', mode: 'default' } }, ['text LIKE $1', '%a%']],
    ['not a value', { version: { not: 1 } }, ['NOT (version = $1)', 1]],
    ['not null', { text: { not: null } }, ['text IS NOT NULL']],
    ['not a filter, in the mode of the filter around it', { text: { mode: 'insensitive', not: { contains: 'a' } } }, ['NOT (text ILIKE $1)', '%a%']],
    ['not a filter, in a mode of its own', { text: { mode: 'insensitive', not: { contains: 'a', mode: 'default' } } }, ['NOT (text LIKE $1)', '%a%']],
    ['AND', { AND: [{ version: 1 }, { text: 'a' }] }, ['version = $1 AND text = $2', 1, 'a']],
    ['OR', { OR: [{ version: 1 }, { version: 2 }] }, ['version = $1 OR version = $2', 1, 2]],
    ['OR of nothing', { OR: [] }, ['FALSE']],
    ['NOT, of which every condition is false', { NOT: [{ version: 1 }, { version: 2 }] }, ['NOT (version = $1) AND NOT (version = $2)', 1, 2]],
    ['an undefined filter, as if it were not there', { version: undefined, text: { equals: undefined, contains: 'a' } }, ['text LIKE $1', '%a%']]
  ])('translates %s', (_, where, [sql, ...params]) => {
    const [actual, ...values] = whereSql(where)

    // Which parentheses matter, and are tested, where operators mix: see the next test
    expect(withoutParentheses(actual)).toBe(withoutParentheses(sql))
    expect(values).toEqual(params)
  })

  it('keeps the conditions of each object together', () => {
    expect(whereSql({ version: 1, OR: [{ text: 'a', id: 'x' }, { text: null }] })[0]).toBe('(version = $1 AND ((text = $2 AND id = $3::uuid) OR (text IS NULL)))')
  })

  it.each<[string, Where]>([
    ['an unknown field', { password: 'x' }],
    ['a field that every object inherits', { constructor: 'x' }],
    ['an unknown filter', { text: { search: 'x' } }],
    ['a filter of another type', { version: { contains: 1 } }],
    ['the mode of a field without case', { id: { mode: 'insensitive', equals: 'a' } }],
    ['an unknown mode', { text: { mode: 'x' } }],
    ['a value of another type', { version: '1' }],
    ['an integer out of range', { version: 2 ** 31 }],
    ['a fraction', { version: 1.5 }],
    ['a boolean that is not one', { postDraft: 'true' }],
    ['an invalid date', { createdAt: 'yesterday' }],
    ['a list as a value', { text: ['a'] }],
    ['in without a list', { text: { in: 'a' } }],
    ['null in a list', { text: { in: [null] } }],
    ['contains without text', { text: { contains: 1 } }],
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

  it.each([[{}], [{ id: 'asc', text: 'asc' }], [{ id: 'up' }], [{ password: 'asc' }], [{ constructor: 'asc' }]])('refuses %o', (orderBy) => {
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
    expect(after({ text: 'a', id: 'x' }, { field: 'text', descending: false }, id)[0]).toBe('(((text > $1 OR text IS NULL)) OR (text = $2 AND id > $3::uuid))')
    expect(after({ text: null, id: 'x' }, { field: 'text', descending: false }, id)[0]).toBe('((FALSE) OR (text IS NULL AND id > $1::uuid))')
    expect(after({ text: null, id: 'x' }, { field: 'text', descending: true }, id)[0]).toBe('((text IS NOT NULL) OR (text IS NULL AND id > $1::uuid))')
  })
})

describe('reversed', () => {
  it('turns every direction around', () => {
    expect(reversed([{ field: 'id', descending: false }])).toEqual([{ field: 'id', descending: true }])
  })
})
