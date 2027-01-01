import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { SCHEMA } from './schema';

export interface Q {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
export interface Db {
  /** Accounts and sessions only: runs as the owner, outside any organisation. */
  system<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  /** Everything else: one transaction that can only see this organisation's rows. */
  org<T>(orgId: number, fn: (q: Q) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const wrap = (tx: <T>(fn: (q: Q) => Promise<T>) => Promise<T>, close: () => Promise<void>): Db => ({
  system: tx,
  org: (orgId, fn) =>
    tx(async (q) => {
      await q.query(`select set_config('app.org', $1, true)`, [String(orgId)]);
      await q.query('set local role waypost_app');
      return fn(q);
    }),
  close,
});

/** PostgreSQL that runs inside Node. Give it a folder to keep data, or nothing for a throwaway database. */
export async function openLocal(folder?: string): Promise<Db> {
  const db = new PGlite(folder);
  await db.exec(SCHEMA);
  return wrap(
    (fn) => db.transaction((tx) => fn(tx as unknown as Q)),
    () => db.close(),
  );
}

/** A normal PostgreSQL server. */
export async function openServer(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  await pool.query(SCHEMA);
  return wrap(
    async (fn) => {
      const c = await pool.connect();
      try {
        await c.query('begin');
        const out = await fn(c as unknown as Q);
        await c.query('commit');
        return out;
      } catch (e) {
        await c.query('rollback');
        throw e;
      } finally {
        c.release();
      }
    },
    () => pool.end(),
  );
}
