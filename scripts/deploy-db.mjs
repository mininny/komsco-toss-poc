#!/usr/bin/env node
/**
 * Move demo state to RDS.
 *
 *   node scripts/deploy-db.mjs --from-db=<name>           # copy local state (default mode)
 *   node scripts/deploy-db.mjs --fresh                    # seed personas into an empty DB
 *
 * The source database name varies per machine, so pass --from-db (or set
 * PGDATABASE). It falls back to `chak`.
 *
 * Why copying is the default instead of reseeding:
 *
 * PB account recovery secrets live in pb_accounts. Seeding an empty DB mints *new*
 * PB accounts for the same addresses, leaving the shielded balances already in the
 * pool bound to the old ones. That breaks I3 (pool holdings == sum of shielded
 * balances) and skews the collateral gauge in the operator console. Inheriting
 * on-chain state means carrying the DB over as-is.
 *
 * Use --fresh only when nothing exists on-chain either (right after deploying fresh
 * contracts).
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Accepts both --name=value and --name value. */
const arg = (name, fallback) => {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  const next = i === -1 ? null : process.argv[i + 1];
  return next && !next.startsWith('--') ? next : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

const PROFILE = arg('profile', process.env.AWS_PROFILE ?? '');
if (PROFILE) process.env.AWS_PROFILE = PROFILE;

// Must point at the same region as deploy-aws.mjs. A mismatch means RDS is never
// found and the script dies with an unhelpful "RDS가 준비되지 않았습니다".
const REGION = arg('region', process.env.AWS_REGION ?? 'ap-northeast-1');
const PREFIX = arg('prefix', 'chak');
// Local DB to copy from. It varies per machine, so prefer passing --from-db.
const FROM_DB = arg('from-db', process.env.PGDATABASE ?? 'chak');
const PG_CONTAINER = arg('pg-container', 'chak-postgres');
const ENV_FILE = arg('env-file', '.env.devnet-pb');

const die = (m) => {
  console.error(`\n\x1b[31m✗ ${m}\x1b[0m`);
  process.exit(1);
};
const ok = (m) => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const step = (m) => console.log(`\n\x1b[1m▸ ${m}\x1b[0m`);

function aws(args) {
  const r = spawnSync('aws', [...args, '--region', REGION, '--output', 'json'], {
    encoding: 'utf8',
  });
  if (r.status !== 0) die(`aws ${args.slice(0, 2).join(' ')} 실패\n${r.stderr}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}

step('RDS 접속 정보');
const db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', `${PREFIX}-poc-db`])
  .DBInstances?.[0];
if (!db) {
  // The usual cause is the wrong region: the instance is fine, but looking in the
  // wrong place reports only "missing", which explains nothing.
  die(
    `${REGION}에 ${PREFIX}-poc-db가 없습니다.\n` +
      `  리전이 맞는지 확인하십시오 — 배포는 도쿄(ap-northeast-1)에 있습니다.\n` +
      `  다른 곳이라면:  node scripts/deploy-db.mjs --region <리전>`,
  );
}
if (db.DBInstanceStatus !== 'available') {
  die(`RDS가 아직 준비되지 않았습니다 (${db.DBInstanceStatus})`);
}

const password = aws([
  'ssm',
  'get-parameter',
  '--name',
  `/${PREFIX}/prod/DB_MASTER_PASSWORD`,
  '--with-decryption',
]).Parameter.Value;
const host = db.Endpoint.Address;
const port = db.Endpoint.Port;
// Local psql/pg_dump may not have the RDS CA bundle, so connect with require here.
// (The application container ships the CA and uses verify-full.)
const target = `postgres://chak:${encodeURIComponent(password)}@${host}:${port}/chak?sslmode=require`;
ok(`${host}:${port}`);

// Use the local Postgres container's psql/pg_dump — no client needed on the host.
const pg = (args, input) =>
  spawnSync('docker', ['exec', '-i', PG_CONTAINER, ...args], {
    encoding: 'utf8',
    input,
    maxBuffer: 512 * 1024 * 1024,
  });

if (flag('fresh')) {
  step('빈 DB에 시딩');
  const r = spawnSync('pnpm', ['--filter', '@chak/api', 'seed'], {
    stdio: 'inherit',
    cwd: ROOT,
    env: { ...process.env, ENV_FILE, DATABASE_URL: target },
  });
  if (r.status !== 0) die('시딩 실패');
  ok('페르소나·지갑 등록 완료');
} else {
  step(`로컬 ${FROM_DB} → RDS 복제`);

  const exists = pg([
    'psql',
    '-U',
    'chak',
    '-tAc',
    `SELECT 1 FROM pg_database WHERE datname='${FROM_DB}'`,
  ]);
  if (exists.stdout.trim() !== '1') die(`로컬에 ${FROM_DB} 데이터베이스가 없습니다`);

  const dump = pg([
    'pg_dump',
    '-U',
    'chak',
    '-d',
    FROM_DB,
    '--no-owner',
    '--no-acl',
    '--clean',
    '--if-exists',
  ]);
  if (dump.status !== 0) die(`pg_dump 실패\n${dump.stderr}`);
  ok(`덤프 ${(dump.stdout.length / 1024).toFixed(0)} KB`);

  const restore = pg(['psql', '-v', 'ON_ERROR_STOP=1', target], dump.stdout);
  if (restore.status !== 0) die(`복원 실패\n${restore.stderr.split('\n').slice(-15).join('\n')}`);
  ok('복원 완료');
}

step('검증');
const counts = pg([
  'psql',
  target,
  '-tAc',
  `SELECT 'actors=' || (SELECT count(*) FROM actors)
       || ' wallets=' || (SELECT count(*) FROM wallets)
       || ' pb_accounts=' || (SELECT count(*) FROM pb_accounts)`,
]);
if (counts.status !== 0) die(`검증 실패\n${counts.stderr}`);
ok(counts.stdout.trim());

// Migrations create app_users on the container's first boot. In the recommended
// order (copy first) it is normally absent, so this is not a failure.
const users = pg(['psql', target, '-tAc', 'SELECT count(*) FROM app_users']);
ok(
  users.status === 0
    ? `app_users=${users.stdout.trim()} (데모 가입 계정)`
    : 'app_users 없음 — API 첫 기동 시 마이그레이션이 생성합니다',
);
console.log('\n\x1b[1m완료\x1b[0m — API를 재시작하면 새 상태를 읽습니다:');
console.log(`  node scripts/deploy-aws.mjs --only=app --web-origin=<vercel 주소>`);
