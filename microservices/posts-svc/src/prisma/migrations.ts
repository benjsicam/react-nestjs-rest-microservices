import { createPostgresControlClient } from '@prisma/orm-postgres/control'

import { connectionString, directDatabaseUrl } from './database-url'
import contractJson from './contract.json'

/**
 * Brings the database to the service's data contract: applies the migrations of `migrationsDir` that it does not have
 * yet, and signs it, by which the client knows that it fits. Replicas that start at once wait for each other. Returns
 * what was done, for the log.
 *
 * On a database that Prisma 7 migrated, the steps of the first migration find nothing left to do, and it is signed.
 *
 * The service does this itself, rather than with the Prisma CLI: its image does without the CLI's hundreds of megabytes.
 */
export async function migrate(migrationsDir: string): Promise<string> {
  const client = createPostgresControlClient({ connection: connectionString(directDatabaseUrl()) })

  try {
    const result = await client.migrate({ contract: contractJson, migrationsDir, invocation: { cwd: process.cwd(), configPath: undefined, dbGiven: true } })

    if (result.ok === false) throw result.failure

    return result.value.summary
  } finally {
    await client.close()
  }
}
