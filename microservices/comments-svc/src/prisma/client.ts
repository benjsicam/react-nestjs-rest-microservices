import { Logger } from '@nestjs/common'
import { ResultType } from '@prisma/orm-postgres/components/runtime'
import postgres from '@prisma/orm-postgres/runtime'
import { contractFromJson } from '@prisma/orm-postgres/static'
import { Pool } from 'pg'

import type { Contract } from './contract'
import contractJson from './contract.json'

/** The service's data contract, which `npm run prisma:emit` compiles from prisma/contract.prisma. */
export const contract = contractFromJson<Contract>(contractJson)

const logger = new Logger('Prisma')

/** What Prisma has to say, such as that the database is not migrated, goes to the service's log. */
const log = {
  info: (event: unknown) => logger.log(event),
  warn: (event: unknown) => logger.warn(event),
  error: (event: unknown) => logger.error(event)
}

/** A Prisma client over a pool of connections. */
export const createClient = (pool: Pool) => postgres({ contract, pg: pool, log })

export type Client = ReturnType<typeof createClient>

/** Prisma's ORM, of a client or of a transaction: a collection for each model. */
export type Orm = Client['orm']['public']

export type Comment = ResultType<Orm['Comment']>
