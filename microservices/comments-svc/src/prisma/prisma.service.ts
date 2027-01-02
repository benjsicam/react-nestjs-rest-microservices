import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { Pool } from 'pg'

import { Client, Comment, createClient, Orm } from './client'
import { connectionString, databaseUrl } from './database-url'
import { modelFields } from './model-fields'
import { RecordStore } from './record-store'

const commentsOf = (orm: Orm) => new RecordStore<Comment>(orm.Comment, modelFields('Comment'))

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  /** The service's own pool, rather than one that Prisma opens, so that the health check and the shutdown can use it. */
  private readonly pool: Pool

  /** Prisma's client, for what the store does not do. */
  readonly client: Client

  readonly comment: RecordStore<Comment>

  constructor() {
    this.pool = new Pool({ connectionString: connectionString(databaseUrl()) })
    // An idle connection that broke, as when the database restarts: the pool drops it, and the next query opens another
    this.pool.on('error', () => undefined)
    this.client = createClient(this.pool)
    this.comment = commentsOf(this.client.orm.public)
  }

  /** Runs `work` in a transaction, which rolls back when it throws, with the store of the transaction's records. */
  transaction<R>(work: (comment: RecordStore<Comment>) => Promise<R>): Promise<R> {
    return this.client.transaction((tx) => work(commentsOf(tx.orm.public)))
  }

  /** Connects, so that the service does not start without its database. */
  async onModuleInit(): Promise<void> {
    await this.pool.query('SELECT 1')
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.close()
    // Prisma leaves open a pool it was given
    await this.pool.end()
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1')

      return true
    } catch {
      return false
    }
  }
}
