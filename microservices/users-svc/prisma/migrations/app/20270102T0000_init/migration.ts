#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/739a47e6d8f4af5a0dd0fc88b5c12708915400f2259e5288829fe49571d22ae6/contract';
import endContract from '../../snapshots/739a47e6d8f4af5a0dd0fc88b5c12708915400f2259e5288829fe49571d22ae6/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  col,
  fn,
  lit,
  primaryKey,
  rawSql,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<never, End> {
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createSchema({ schema: 'public' }),
      this.createTable({
        schema: 'public',
        table: 'search_outbox',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('record', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('seq', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
        ],
        constraints: [primaryKey(['seq'], { name: 'search_outbox_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'users',
        columns: [
          col('age', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('email', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('password', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('version', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'users_pkey' })],
      }),
      this.createIndex({
        schema: 'public',
        table: 'users',
        index: 'users_email_key',
        columns: ['email'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'users',
        index: 'users_name_idx',
        columns: ['name'],
      }),
      // A trigger queues the id of every user who signs up, is deleted, or has their name or creation time changed (the
      // two fields the search index keeps of a user: never the email), in the change's own transaction, so that no change
      // can be lost on its way to the index. search-svc reads the queue (listChanges) and takes off it what it indexed
      // (ackChanges); a new index queues every user (queueReindex).
      rawSql({
        id: 'function.queue_search_change',
        label: 'Create function "queue_search_change"',
        operationClass: 'additive',
        target: { id: 'postgres' },
        precheck: [
          {
            description: 'search_outbox exists',
            sql: `SELECT to_regclass('public.search_outbox') IS NOT NULL AS "result"`,
          },
        ],
        execute: [
          {
            description: 'create the function',
            sql: `CREATE FUNCTION public.queue_search_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    EXECUTE format('INSERT INTO %I.search_outbox (record) VALUES ($1)', TG_TABLE_SCHEMA)
        USING CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
    RETURN NULL;
END;
$$`,
          },
        ],
        postcheck: [
          {
            description: 'queue_search_change exists',
            sql: `SELECT to_regprocedure('public.queue_search_change()') IS NOT NULL AS "result"`,
          },
        ],
      }),
      rawSql({
        id: 'trigger.users_search_outbox',
        label: 'Create trigger "users_search_outbox" on "users"',
        operationClass: 'additive',
        target: { id: 'postgres' },
        precheck: [
          {
            description: 'users exists',
            sql: `SELECT to_regclass('public.users') IS NOT NULL AS "result"`,
          },
        ],
        execute: [
          {
            description: 'create the trigger',
            sql: `CREATE TRIGGER users_search_outbox
    AFTER INSERT OR DELETE OR UPDATE OF name, created_at ON public.users
    FOR EACH ROW EXECUTE FUNCTION public.queue_search_change()`,
          },
        ],
        postcheck: [
          {
            description: 'users_search_outbox exists',
            sql: `SELECT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass('public.users') AND tgname = 'users_search_outbox') AS "result"`,
          },
        ],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
