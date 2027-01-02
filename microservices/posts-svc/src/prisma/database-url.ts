/**
 * Builds the PostgreSQL connection string the service uses at runtime.
 *
 * DATABASE_URL wins when it is set. Otherwise the URL is assembled from the
 * DB_* variables the services have always used, so existing docker-compose,
 * Kubernetes and CI configuration keeps working.
 *
 * When PgBouncer sits in front of Postgres, this is the pooled address
 * (DB_HOST/DB_PORT point at PgBouncer).
 */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DATABASE_URL) return env.DATABASE_URL

  return buildUrl(env, env.DB_HOST, env.DB_PORT)
}

/**
 * Builds the connection string for migrations (see migrations.ts) and the Prisma CLI.
 *
 * Migrations need a direct connection to Postgres: they expect to keep one
 * server session, which a transaction-mode pooler such as PgBouncer does not
 * guarantee.
 *
 * DIRECT_DATABASE_URL wins, then DB_DIRECT_HOST/DB_DIRECT_PORT with the other
 * DB_* variables. Without either it falls back to {@link databaseUrl}, which is
 * right when there is no pooler.
 */
export function directDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DIRECT_DATABASE_URL) return env.DIRECT_DATABASE_URL
  if (!env.DB_DIRECT_HOST) return databaseUrl(env)

  return buildUrl(env, env.DB_DIRECT_HOST, env.DB_DIRECT_PORT || env.DB_PORT)
}

/** The schema of the tables: the data contract (prisma/contract.prisma) names it, so it cannot be configured. */
const SCHEMA = 'public'

/**
 * A URL as node-postgres takes it, without the parameters that only Prisma 7 and earlier read:
 *
 * - `schema`, which can only be that of the contract. Another one is refused, rather than ignored: the service would
 *   find none of its records.
 * - `pgbouncer`, which is not needed: node-postgres sends unnamed statements, which PgBouncer's transaction pooling
 *   handles.
 */
export function connectionString(databaseUrl: string): string {
  const url = new URL(databaseUrl)
  const schema = url.searchParams.get('schema') || SCHEMA

  if (schema !== SCHEMA) throw new Error(`The database schema must be "${SCHEMA}", not "${schema}" (DB_SCHEMA, or the schema parameter of the database URLs).`)

  url.searchParams.delete('schema')
  url.searchParams.delete('pgbouncer')

  return url.toString()
}

function buildUrl(env: NodeJS.ProcessEnv, host?: string, port?: string): string {
  const user = encodeURIComponent(env.DB_USERNAME || 'postgres')
  const password = encodeURIComponent(env.DB_PASSWORD || '')
  const database = env.DB_DATABASE || 'postgres'
  const schema = env.DB_SCHEMA || 'public'

  return `postgresql://${user}:${password}@${host || 'localhost'}:${port || '5432'}/${database}?schema=${encodeURIComponent(schema)}`
}
