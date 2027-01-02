import { beforeAll, describe, expect, it } from 'vitest'

import { Logger } from '@nestjs/common'

import { InvalidQueryError } from '../commons/query-args'
import { fakePool } from '../testing/database'
import { Comment, createClient } from './client'
import { modelFields } from './model-fields'
import { RecordStore } from './record-store'

const COLUMNS = ['author', 'created_at', 'id', 'post', 'post_author', 'post_draft', 'text', 'updated_at', 'version']

const row = (id: string, text: string | null = 'a') => ({ id, text, author: null, post: null, post_author: null, post_draft: false, version: 0, created_at: '2026-01-01 00:00:00+00', updated_at: '2026-01-01 00:00:00+00' })

const setup = (...answers: { rows?: unknown[]; rowCount?: number }[]) => {
  const { pool, statements } = fakePool(...answers)
  const store = new RecordStore<Comment>(createClient(pool).orm.public.Comment, modelFields('Comment'))
  /** The statements sent, without the names of the table in front of its columns. */
  const sent = () => statements.map(({ text, values }) => [text.replaceAll('"comments".', '').replaceAll('"', ''), ...values])

  return { store, sent }
}

describe('RecordStore', () => {
  // The tests have no database, which Prisma warns is not signed
  beforeAll(() => Logger.overrideLogger(false))

  it('finds records, by the names and types of the model', async () => {
    const { store, sent } = setup({ rows: [row('a')] })

    await expect(store.findMany({ where: { text: 'a' }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 2 })).resolves.toEqual([
      { id: 'a', text: 'a', author: null, post: null, postAuthor: null, postDraft: false, version: 0, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z') }
    ])
    expect(sent()).toEqual([[expect.stringMatching(/^SELECT .* FROM public\.comments WHERE \(+text = \$1\)+ ORDER BY created_at DESC, id ASC LIMIT 2$/), 'a']])
  })

  it('reads the fields selected, or all but those omitted', async () => {
    const { store, sent } = setup()

    await store.findMany({ select: { id: true, createdAt: true } })
    await store.findFirst({ omit: { text: true } })
    await store.findUnique('a', { select: { id: true } })

    const columns = sent().map(([sql]) =>
      [
        ...String(sql)
          .split(' FROM ')[0]
          .matchAll(/ AS (\w+)/g)
      ]
        .map(([, column]) => column)
        .sort()
    )
    expect(columns).toEqual([['created_at', 'id'], COLUMNS.filter((column) => column !== 'text'), ['id']])
  })

  it('refuses to select a field the model does not have', async () => {
    const { store, sent } = setup()

    await expect(store.findMany({ select: { secret: true } })).rejects.toThrow(InvalidQueryError)
    expect(sent()).toEqual([])
  })

  it('reads the page after a record, in the order of the values the record has', async () => {
    const { store, sent } = setup({ rows: [{ text: 'b', id: 'b' }] }, { rows: [row('c'), row('d')] })

    const page = await store.findMany({ where: { version: 0 }, orderBy: [{ text: 'desc' }, { id: 'asc' }], take: 2, after: 'b' })

    expect(page.map(({ id }) => id)).toEqual(['c', 'd'])
    expect(sent()).toEqual([
      [expect.stringMatching(/WHERE id = \$1::uuid LIMIT 1$/), 'b'],
      [expect.stringMatching(/version = .* ORDER BY text DESC, id ASC LIMIT 2$/), 0, 'b', 'b', 'b']
    ])
  })

  it('reads the page before a record backward, and returns it in order', async () => {
    const { store, sent } = setup({ rows: [{ id: 'c' }] }, { rows: [row('b'), row('a')] })

    const page = await store.findMany({ orderBy: [{ id: 'asc' }], take: 2, before: 'c' })

    expect(page.map(({ id }) => id)).toEqual(['a', 'b'])
    expect(sent()[1]).toEqual([expect.stringMatching(/id < \$1::uuid.* ORDER BY id DESC LIMIT 2$/), 'c'])
  })

  it('finds an empty page after a record that was deleted', async () => {
    const { store, sent } = setup()

    await expect(store.findMany({ orderBy: [{ id: 'asc' }], after: 'gone' })).resolves.toEqual([])
    expect(sent()).toHaveLength(1)
  })

  it('counts records', async () => {
    const { store } = setup({ rows: [{ total: 3 }] })

    await expect(store.count({ where: { version: 0 } })).resolves.toBe(3)
  })

  it('creates a record with an id and its dates', async () => {
    const { store, sent } = setup({ rows: [row('a')] })

    await expect(store.create({ text: 'a' })).resolves.toEqual(expect.objectContaining({ id: 'a' }))
    expect(sent()[0]).toEqual([expect.stringContaining('INSERT INTO public.comments (text, created_at, id, updated_at)'), 'a', expect.any(String), expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-7/), expect.any(String)])
  })

  it('updates a record, and increments its version', async () => {
    const { store, sent } = setup({ rows: [row('a')] })

    await expect(store.update('a', { text: 'b' })).resolves.toEqual(expect.objectContaining({ id: 'a' }))
    expect(sent()[0]).toEqual([expect.stringMatching(/^UPDATE public\.comments SET text = \$1, version = version \+ 1, updated_at = \$2 WHERE id = \$3::uuid/), 'b', expect.any(String), 'a'])
    await expect(store.update('gone', {})).resolves.toBeNull()
  })

  it('updates the records that match, with the updatedAt given, and deletes them', async () => {
    const { store, sent } = setup({ rowCount: 2 }, { rowCount: 3 })

    await expect(store.updateMany({ where: { version: 0 }, data: { text: 'b', updatedAt: new Date(0) } })).resolves.toBe(2)
    await expect(store.deleteMany({ where: { version: 0 } })).resolves.toBe(3)
    expect(sent()).toEqual([
      [expect.stringMatching(/^UPDATE public\.comments SET text = \$1, updated_at = \$2 WHERE/), 'b', '1970-01-01T00:00:00.000Z', 0],
      [expect.stringMatching(/^DELETE FROM public\.comments WHERE/), 0]
    ])
  })
})
