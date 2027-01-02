// Applies the service's pending migrations, then exits: docker-entrypoint.sh runs it before the service starts, and
// `npm run prisma:migrate` in development and CI.
import { join } from 'path'

import { migrate } from './prisma/migrations'

migrate(join(__dirname, '../prisma/migrations')).then(
  (summary) => process.stdout.write(`${summary}\n`),
  (error: unknown) => {
    const { message, why, fix } = error as { message?: string; why?: string; fix?: string }

    // {bin} stands for the Prisma CLI in Prisma's advice
    process.stderr.write(`Failed to migrate the database: ${[message, why, fix].filter(Boolean).join(' ').replaceAll('{bin}', 'npx prisma')}\n`)
    process.exitCode = 1
  }
)
