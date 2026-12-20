import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { PinoLogger } from 'nestjs-pino'

import { OpenSearch } from '../opensearch/opensearch'

/**
 * The version of index.json, the index's settings and mappings, which are the same in every implementation of the
 * blog. Change it with them: search-svc then builds an index of the new version beside the one it serves, fills it,
 * and swaps to it.
 */
export const MAPPING_VERSION = 1

/** The index's settings and mappings. */
export const definition: object = JSON.parse(readFileSync(join(__dirname, 'index.json'), 'utf8'))

/** The actions that point alias to index only, from the indices it pointed to. */
export const moveAlias = (alias: string, from: string[], index: string): object[] => [...from.filter((old) => old !== index).map((old) => ({ remove: { index: old, alias } })), { add: { index, alias } }]

const sameIndices = (indices: string[], index: string): boolean => indices.length === 1 && indices[0] === index

/**
 * The search index: one OpenSearch index per mapping version (blog-search-v1, ...), a read alias that searches use
 * (blog-search), and a write alias that indexing uses (blog-search-write). Both point to the current version, except
 * while it fills: the read alias stays on the previous version until every record is in the new one.
 */
export class SearchIndex {
  /** The read alias. */
  readonly alias: string
  readonly writeAlias: string
  /** The index of the current version. */
  readonly name: string

  constructor(
    readonly openSearch: OpenSearch,
    prefix: string,
    private readonly logger: PinoLogger
  ) {
    this.alias = prefix
    this.writeAlias = `${prefix}-write`
    this.name = `${prefix}-v${MAPPING_VERSION}`
  }

  /**
   * Creates the current version if it does not exist, and points the write alias to it. Returns whether the version is
   * to be filled, because it has not been filled yet: then every record is queued again (see Indexer), and the read
   * alias moves to it once they are all indexed (promote, which marks it filled). With no previous version to serve
   * meanwhile, the read alias moves to it at once, and searches find more records as it fills. A fill that stopped
   * before every feed queued its records (a service down, search-svc restarted) starts over.
   */
  async prepare(): Promise<boolean> {
    if (!(await this.openSearch.exists(this.name))) {
      await this.openSearch.create(this.name, definition)
      this.logger.info({ index: this.name }, 'Created the search index')
    }

    const writing = await this.openSearch.aliased(this.writeAlias)

    if (!sameIndices(writing, this.name)) await this.openSearch.updateAliases(moveAlias(this.writeAlias, writing, this.name))

    const filled = await this.openSearch.filled(this.name)
    const reading = await this.openSearch.aliased(this.alias)

    if (filled && reading.includes(this.name)) return false

    if (reading.length === 0) await this.openSearch.updateAliases(moveAlias(this.alias, [], this.name))

    return true
  }

  /** Moves the read alias to the current version, once it has every record, marks the version filled, and deletes the versions it leaves. */
  async promote(): Promise<void> {
    const reading = await this.openSearch.aliased(this.alias)

    if (!sameIndices(reading, this.name)) {
      await this.openSearch.updateAliases(moveAlias(this.alias, reading, this.name))
      this.logger.info({ index: this.name }, 'Searches use the new search index')
    }

    // Last: should it fail, the fill starts over, which changes nothing but the time it takes
    await this.openSearch.markFilled(this.name)

    for (const old of reading.filter((index) => index !== this.name)) {
      // The new version serves already: an old one left behind only takes space
      await this.openSearch.delete(old).catch((error: unknown) => this.logger.warn({ index: old, err: error }, 'Failed to delete an old search index'))
    }
  }
}
