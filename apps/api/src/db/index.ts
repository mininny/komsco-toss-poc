import pg from 'pg';
import { config } from '../config.ts';

// numeric(78,0) / bigint 를 문자열이 아닌 정확한 값으로 받기 위한 파서.
// bigint는 JS number로 넘어오면 정밀도를 잃으므로 문자열로 유지하고 호출부에서 BigInt화한다.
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

/** 트랜잭션 헬퍼. cb 안에서 던지면 롤백된다. */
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

/** 릴레이어별 직렬화를 위한 advisory lock */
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
