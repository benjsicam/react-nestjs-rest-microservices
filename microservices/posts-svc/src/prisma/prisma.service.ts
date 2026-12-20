import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { PrismaPg } from '@prisma/adapter-pg'

import { PrismaClient } from '../generated/prisma/client'
import { databaseUrl } from './database-url'

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  /** The schema of the service's tables, which every query names (see below). */
  readonly schema: string

  constructor() {
    const url = new URL(databaseUrl())
    const schema = url.searchParams.get('schema') || 'public'

    url.searchParams.delete('schema')
    // `pgbouncer=true` is a Prisma query-engine flag that node-postgres does not
    // understand. It is not needed here: the pg driver adapter sends unnamed
    // statements, which PgBouncer's transaction pooling handles, and the schema
    // is qualified in each query instead of set with search_path.
    url.searchParams.delete('pgbouncer')

    super({ adapter: new PrismaPg({ connectionString: url.toString() }, { schema }) })
    this.schema = schema
  }

  /** A table of the service's schema, quoted for raw SQL, which must name the schema as Prisma's own queries do. */
  qualified(table: string): string {
    const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

    return `${quote(this.schema)}.${quote(table)}`
  }

  async onModuleInit(): Promise<void> {
    await this.$connect()
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect()
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.$queryRaw`SELECT 1`

      return true
    } catch {
      return false
    }
  }
}
