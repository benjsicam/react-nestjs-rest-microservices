import { describe, expect, it, vi } from 'vitest'

import { PinoLogger } from 'nestjs-pino'

import { OpenSearch } from '../opensearch/opensearch'
import { definition, MAPPING_VERSION, moveAlias, SearchIndex } from './search-index'

/** A cluster whose indices and aliases are in memory. */
const cluster = ({ indices = [] as string[], aliases = {} as Record<string, string[]>, filled = [] as string[] } = {}) => {
  const state = { indices: new Set(indices), aliases: new Map(Object.entries(aliases)), filled: new Set(filled) }
  const openSearch = {
    exists: vi.fn(async (index: string) => state.indices.has(index)),
    create: vi.fn(async (index: string) => void state.indices.add(index)),
    aliased: vi.fn(async (alias: string) => state.aliases.get(alias) ?? []),
    filled: vi.fn(async (index: string) => state.filled.has(index)),
    markFilled: vi.fn(async (index: string) => void state.filled.add(index)),
    updateAliases: vi.fn(async (actions: { add?: { index: string; alias: string }; remove?: { index: string; alias: string } }[]) => {
      for (const { add, remove } of actions) {
        if (remove)
          state.aliases.set(
            remove.alias,
            (state.aliases.get(remove.alias) ?? []).filter((index) => index !== remove.index)
          )
        if (add) state.aliases.set(add.alias, [...(state.aliases.get(add.alias) ?? []), add.index])
      }
    }),
    delete: vi.fn(async (index: string) => void state.indices.delete(index))
  }
  const logger = { info: vi.fn(), warn: vi.fn() }

  return { state, openSearch, logger, index: new SearchIndex(openSearch as unknown as OpenSearch, 'blog-search', logger as unknown as PinoLogger) }
}

describe('SearchIndex', () => {
  it('names its versions and aliases after the prefix', () => {
    const { index } = cluster()

    expect([index.alias, index.writeAlias, index.name]).toEqual(['blog-search', 'blog-search-write', `blog-search-v${MAPPING_VERSION}`])
  })

  it('keeps the settings and mappings of every implementation of the blog', () => {
    expect(definition).toMatchObject({ mappings: { dynamic: 'strict', properties: { name: { type: 'text' }, draft: { type: 'boolean' } } } })
    expect(definition).not.toHaveProperty('mappings.properties.email')
  })

  it('moves an alias to an index only', () => {
    expect(moveAlias('blog-search', ['blog-search-v0', 'blog-search-v1'], 'blog-search-v1')).toEqual([{ remove: { index: 'blog-search-v0', alias: 'blog-search' } }, { add: { index: 'blog-search-v1', alias: 'blog-search' } }])
  })

  it('creates the first version, points both aliases to it, and fills it while it serves', async () => {
    const { state, index, openSearch } = cluster()

    await expect(index.prepare()).resolves.toBe(true)

    expect(openSearch.create).toHaveBeenCalledWith('blog-search-v1', definition)
    expect(state.aliases.get('blog-search-write')).toEqual(['blog-search-v1'])
    expect(state.aliases.get('blog-search')).toEqual(['blog-search-v1'])
  })

  it('fills a new version while the previous one serves, then swaps to it, marks it filled and deletes the previous one', async () => {
    const { state, index } = cluster({ indices: ['blog-search-v0'], aliases: { 'blog-search': ['blog-search-v0'], 'blog-search-write': ['blog-search-v0'] }, filled: ['blog-search-v0'] })

    await expect(index.prepare()).resolves.toBe(true)
    expect(state.aliases.get('blog-search-write')).toEqual(['blog-search-v1'])
    expect(state.aliases.get('blog-search')).toEqual(['blog-search-v0'])

    await index.promote()

    expect(state.aliases.get('blog-search')).toEqual(['blog-search-v1'])
    expect(state.filled.has('blog-search-v1')).toBe(true)
    expect(state.indices.has('blog-search-v0')).toBe(false)
  })

  it('leaves a filled version that serves as it is', async () => {
    const { index, openSearch } = cluster({ indices: ['blog-search-v1'], aliases: { 'blog-search': ['blog-search-v1'], 'blog-search-write': ['blog-search-v1'] }, filled: ['blog-search-v1'] })

    await expect(index.prepare()).resolves.toBe(false)
    expect(openSearch.create).not.toHaveBeenCalled()
    expect(openSearch.updateAliases).not.toHaveBeenCalled()
  })

  it('fills again a version that serves but was never marked filled: a fill cut short', async () => {
    const { index } = cluster({ indices: ['blog-search-v1'], aliases: { 'blog-search': ['blog-search-v1'], 'blog-search-write': ['blog-search-v1'] } })

    await expect(index.prepare()).resolves.toBe(true)
  })

  it('marks a version filled even when the read alias is on it already, and keeps it when an old version cannot be deleted', async () => {
    const { state, index, openSearch, logger } = cluster({ indices: ['blog-search-v0', 'blog-search-v1'], aliases: { 'blog-search': ['blog-search-v1'] } })

    await index.promote()
    expect(openSearch.updateAliases).not.toHaveBeenCalled()
    expect(state.filled.has('blog-search-v1')).toBe(true)

    state.aliases.set('blog-search', ['blog-search-v0'])
    openSearch.delete.mockRejectedValueOnce(new Error('opensearch: status 403: security_exception'))

    await index.promote()
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ index: 'blog-search-v0' }), 'Failed to delete an old search index')
  })
})
