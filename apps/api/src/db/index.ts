import pg from 'pg';
import { config } from '../config.ts';

// Parsers that keep numeric(78,0) and bigint exact.
// A bigint loses precision as a JS number, so keep the string and let callers BigInt it.
pg.types.setTypeParser(20, (v) => v); // int8
pg.types.setTypeParser(1700, (v) => v); // numeric

/**
 * Query pool.
 *
 * `connectionTimeoutMillis` matters more than it looks: with the default (wait
 * forever) an exhausted pool is indistinguishable from a healthy one that is
 * merely busy — every caller parks and nothing is logged. A bounded wait turns
 * exhaustion into an error the caller reports and the sweep retries.
 */
export const pool = new pg.Pool({
  connectionString: config.app.databaseUrl,
  max: 12,
  connectionTimeoutMillis: 10_000,
});

/**
 * Advisory-lock sessions, kept apart from the query pool.
 *
 * A lock lives on its session, so withAdvisoryLock has to hold a connection for
 * as long as the caller holds the lock. Taking that connection from `pool` made
 * lock holders compete with the work they are holding the lock *for*: submit()
 * takes a chain-op lock and then reads chain_txs (chain/txQueue.ts), so twelve
 * concurrent submits held all twelve clients and each waited for a thirteenth
 * that could not exist. That deadlock is silent — Postgres sees twelve idle
 * sessions and no blocked query — and it wedged the deployed API in 2026-08.
 *
 * Capped below `pool`'s max so every holder can still get a client to work with.
 * Callers that fan out over many accounts bound themselves further (privacy/pb.ts
 * SESSION_FANOUT), leaving slots here for live traffic while metrics are read.
 */
const lockPool = new pg.Pool({
  connectionString: config.app.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 10_000,
  // The one-shot scripts end `pool` and expect the process to exit; this pool is
  // not theirs to close, so let an idle socket here stop holding the process open.
  allowExitOnIdle: true,
});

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
  const c = await lockPool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    return await cb();
  } finally {
    await c.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => {});
    c.release();
  }
}
