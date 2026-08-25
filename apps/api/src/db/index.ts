import pg from 'pg';
import { config } from '../config.ts';

// Parsers that keep numeric(78,0) and bigint exact.
// A bigint loses precision as a JS number, so keep the string and let callers BigInt it.
pg.types.setTypeParser(20, (v) => v); // int8
pg.types.setTypeParser(1700, (v) => v); // numeric

export const pool = new pg.Pool({ connectionString: config.app.databaseUrl, max: 12 });

export type Row = Record<string, any>;

export async function q<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await pool.query(sql, params as any[]);
  return r.rows as T[];
}

export async function q1<T extends Row = Row>(
  sql: string,
  params: unknown[] = [],
): Promise<T | null> {
  const rows = await q<T>(sql, params);
  return rows[0] ?? null;
}

export async function exec(sql: string, params: unknown[] = []): Promise<number> {
  const r = await pool.query(sql, params as any[]);
  return r.rowCount ?? 0;
}

/** Transaction helper. Throwing inside cb rolls back. */
export async function tx<T>(cb: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await cb(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Advisory lock used to serialize per relayer */
export async function withAdvisoryLock<T>(key: string, cb: () => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    return await cb();
  } finally {
    await c.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => {});
    c.release();
  }
}
