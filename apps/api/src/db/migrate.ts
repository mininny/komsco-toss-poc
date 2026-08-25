import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pool } from './index.ts';
import { config } from '../config.ts';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Creates the database DATABASE_URL points at, if missing.
 *
 * The local chain demo uses a different DB than devnet (.env.local). The shielded
 * balance ledger maps 1:1 onto chain state (I3), so sharing one DB across chains
 * breaks "pool holdings == sum of shielded balances". Keep them separate without
 * making anyone create the DB by hand.
 */
async function ensureDatabase(): Promise<void> {
  const url = new URL(config.app.databaseUrl);
  const dbName = decodeURIComponent(url.pathname.slice(1));
  if (!dbName) throw new Error('DATABASE_URL에 데이터베이스 이름이 없습니다');

  const adminUrl = new URL(url.toString());
  adminUrl.pathname = '/postgres';
  const quoted = `"${dbName.replace(/"/g, '""')}"`;

  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    // RESET_DB=1 keeps a fresh chain from being paired with a stale DB. The
    // shielded ledger is 1:1 with chain state (I3), so resetting only one diverges.
    if (process.env.RESET_DB === '1') {
      console.log(`dropping database ${dbName} (RESET_DB=1)`);
      await admin.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
    }

    const r = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (r.rowCount === 0) {
      // Identifiers cannot be parameter-bound, so escape them as quoted identifiers
      await admin.query(`CREATE DATABASE ${quoted}`);
      console.log(`created database ${dbName}`);
    }
  } finally {
    await admin.end();
  }
}

export async function migrate(): Promise<void> {
  await ensureDatabase();
  const sql = readFileSync(join(here, 'schema.sql'), 'utf8');
  await pool.query(sql);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  migrate()
    .then(() => {
      console.log('migrated');
      return pool.end();
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
