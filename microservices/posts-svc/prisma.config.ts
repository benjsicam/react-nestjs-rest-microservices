import { defineConfig as ormConfig } from '@prisma/orm-postgres/config'
import { definePrismaConfig } from 'prisma/config'

import { directDatabaseUrl } from './src/prisma/database-url.ts'

// For the Prisma CLI, which development and CI use: the service applies its migrations itself (src/migrate.ts).
export default definePrismaConfig({
  orm: ormConfig({
    contract: './prisma/contract.prisma',
    output: './src/prisma',
    migrations: { dir: './prisma/migrations' },
    // Directly to PostgreSQL rather than through PgBouncer, as the service's own migrations are
    db: { connection: directDatabaseUrl() }
  })
})
