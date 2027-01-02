import { Pool } from 'pg'

export interface IStatement {
  text: string
  values: unknown[]
}

/** What Prisma sends besides the queries: a check of the connection (''), its settings, and the look for its signature. */
const HOUSEKEEPING = /^$|set_config|pg_catalog/

/**
 * A pool of connections to no database, for unit tests: it records the statements sent, and answers each query with the
 * next of `answers`, or without a row.
 */
export function fakePool(...answers: { rows?: unknown[]; rowCount?: number }[]) {
  const statements: IStatement[] = []

  const query = async (config: string | IStatement) => {
    const { text, values = [] } = typeof config === 'string' ? { text: config } : config

    if (HOUSEKEEPING.test(text)) return { rows: [], rowCount: 0 }

    statements.push({ text, values })

    const { rows = [], rowCount = rows.length } = (/^(BEGIN|COMMIT|ROLLBACK)/.test(text) ? undefined : answers.shift()) ?? {}

    return { rows, rowCount }
  }
  const client = { query, on: () => client, once: () => client, off: () => client, removeListener: () => client, release: () => undefined }
  // The counts are how Prisma knows a pool
  const pool = { totalCount: 0, idleCount: 0, waitingCount: 0, connect: async () => client, on: () => pool }

  return { pool: pool as unknown as Pool, statements }
}
