#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/f0745cd9baffb814960319161b2dd52da9904ea0b2e4f3855837da499da79bcf/contract';
import endContract from '../../snapshots/f0745cd9baffb814960319161b2dd52da9904ea0b2e4f3855837da499da79bcf/contract.json' with { type: 'json' };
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
        table: 'comments',
        columns: [
          col('author', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('post', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('post_author', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('post_draft', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('text', 'text', { codecRef: { codecId: 'pg/text@1' } }),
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
        constraints: [primaryKey(['id'], { name: 'comments_pkey' })],
      }),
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
      this.createIndex({
        schema: 'public',
        table: 'comments',
        index: 'comments_author_idx',
        columns: ['author'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'comments',
        index: 'comments_post_author_idx',
        columns: ['post_author'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'comments',
        index: 'comments_post_idx',
        columns: ['post'],
      }),
      // A trigger queues the id of every comment that is created, deleted, or changed in what the search index keeps of
      // it (its post's visibility included), in the change's own transaction, so that no change can be lost on its way
      // to the index. search-svc reads the queue (listChanges) and takes off it what it indexed (ackChanges); a new
      // index queues every comment (queueReindex). The function writes to the outbox of its table's schema, since
      // queries name their schema rather than rely on search_path.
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
        id: 'trigger.comments_search_outbox',
        label: 'Create trigger "comments_search_outbox" on "comments"',
        operationClass: 'additive',
        target: { id: 'postgres' },
        precheck: [
          {
            description: 'comments exists',
            sql: `SELECT to_regclass('public.comments') IS NOT NULL AS "result"`,
          },
        ],
        execute: [
          {
            description: 'create the trigger',
            sql: `CREATE TRIGGER comments_search_outbox
    AFTER INSERT OR DELETE OR UPDATE OF text, author, post, post_draft, post_author, created_at ON public.comments
    FOR EACH ROW EXECUTE FUNCTION public.queue_search_change()`,
          },
        ],
        postcheck: [
          {
            description: 'comments_search_outbox exists',
            sql: `SELECT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass('public.comments') AND tgname = 'comments_search_outbox') AS "result"`,
          },
        ],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
