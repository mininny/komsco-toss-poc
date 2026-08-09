import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pool } from './index.ts';
import { config } from '../config.ts';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * DATABASE_URL이 가리키는 데이터베이스가 없으면 만든다.
 *
 * 로컬 체인 시연은 데브넷과 다른 DB를 쓴다(.env.local). 은닉 잔액 기장은 체인
 * 상태와 1:1로 대응하므로(I3), 체인을 갈아끼우면서 DB를 공유하면 "풀 보유량 !=
 * 은닉 잔액 합"이 되어 버린다. 그래서 DB를 분리하되, 사람이 손으로 만들 필요는
 * 없게 한다.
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
    // RESET_DB=1 — 체인을 새로 띄웠을 때 DB만 옛 상태로 남는 것을 막는다.
    // 은닉 기장은 체인 상태와 1:1이라(I3) 둘 중 하나만 초기화하면 즉시 불일치가 난다.
    if (process.env.RESET_DB === '1') {
      console.log(`dropping database ${dbName} (RESET_DB=1)`);
      await admin.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
    }

    const r = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (r.rowCount === 0) {
      // 식별자는 파라미터 바인딩이 안 되므로 큰따옴표 이스케이프로 처리한다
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
