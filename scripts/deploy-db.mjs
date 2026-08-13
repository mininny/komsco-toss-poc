#!/usr/bin/env node
/**
 * 데모 상태를 RDS로 옮긴다.
 *
 *   node scripts/deploy-db.mjs --from-db=chak_devnet2     # 로컬 상태 복제 (기본)
 *   node scripts/deploy-db.mjs --fresh                    # 빈 DB에 페르소나만 시딩
 *
 * 왜 새로 시딩하지 않고 복제가 기본인가:
 *
 * PB 계정의 복구 시크릿은 pb_accounts에 있다. 빈 DB에 시딩하면 같은 주소로
 * *새* PB 계정이 만들어지고, 풀에 이미 들어가 있는 은닉 잔액은 옛 계정에 묶인
 * 채 남는다. 그러면 I3(풀 보유량 == 은닉 잔액 합)가 깨져 운영자 콘솔의 담보
 * 게이지가 어긋난다. 온체인 상태를 그대로 물려받으려면 DB도 그대로 옮겨야 한다.
 *
 * --fresh는 온체인에도 아직 아무것도 없을 때(새 컨트랙트 배포 직후)만 쓴다.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** --name=value 와 --name value 를 모두 받는다 */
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

const REGION = arg('region', process.env.AWS_REGION ?? 'ap-northeast-2');
const PREFIX = arg('prefix', 'chak');
const FROM_DB = arg('from-db', 'chak_devnet2');
const PG_CONTAINER = arg('pg-container', 'chak-postgres');
const ENV_FILE = arg('env-file', '.env.devnet-pb');

const die = (m) => {
  console.error(`\n\x1b[31m✗ ${m}\x1b[0m`);
  process.exit(1);
};
const ok = (m) => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const step = (m) => console.log(`\n\x1b[1m▸ ${m}\x1b[0m`);

function aws(args) {
  const r = spawnSync('aws', [...args, '--region', REGION, '--output', 'json'], { encoding: 'utf8' });
  if (r.status !== 0) die(`aws ${args.slice(0, 2).join(' ')} 실패\n${r.stderr}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}

step('RDS 접속 정보');
const db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', `${PREFIX}-poc-db`])
  .DBInstances?.[0];
if (!db || db.DBInstanceStatus !== 'available') die(`RDS가 준비되지 않았습니다 (${db?.DBInstanceStatus ?? '없음'})`);

const password = aws(['ssm', 'get-parameter', '--name', `/${PREFIX}/prod/DB_MASTER_PASSWORD`, '--with-decryption'])
  .Parameter.Value;
const host = db.Endpoint.Address;
const port = db.Endpoint.Port;
// 로컬 psql/pg_dump에는 RDS CA 번들이 없을 수 있으므로 여기서는 require로 붙는다.
// (애플리케이션 컨테이너는 CA를 갖고 있어 verify-full을 쓴다)
const target = `postgres://chak:${encodeURIComponent(password)}@${host}:${port}/chak?sslmode=require`;
ok(`${host}:${port}`);

// psql·pg_dump는 로컬 Postgres 컨테이너 것을 쓴다 — 호스트에 클라이언트를 깔 필요가 없다
const pg = (args, input) =>
  spawnSync('docker', ['exec', '-i', PG_CONTAINER, ...args], {
    encoding: 'utf8', input, maxBuffer: 512 * 1024 * 1024,
  });

if (flag('fresh')) {
  step('빈 DB에 시딩');
  const r = spawnSync('pnpm', ['--filter', '@chak/api', 'seed'], {
    stdio: 'inherit', cwd: ROOT,
    env: { ...process.env, ENV_FILE, DATABASE_URL: target },
  });
  if (r.status !== 0) die('시딩 실패');
  ok('페르소나·지갑 등록 완료');
} else {
  step(`로컬 ${FROM_DB} → RDS 복제`);

  const exists = pg(['psql', '-U', 'chak', '-tAc', `SELECT 1 FROM pg_database WHERE datname='${FROM_DB}'`]);
  if (exists.stdout.trim() !== '1') die(`로컬에 ${FROM_DB} 데이터베이스가 없습니다`);

  const dump = pg(['pg_dump', '-U', 'chak', '-d', FROM_DB, '--no-owner', '--no-acl', '--clean', '--if-exists']);
  if (dump.status !== 0) die(`pg_dump 실패\n${dump.stderr}`);
  ok(`덤프 ${(dump.stdout.length / 1024).toFixed(0)} KB`);

  const restore = pg(['psql', '-v', 'ON_ERROR_STOP=1', target], dump.stdout);
  if (restore.status !== 0) die(`복원 실패\n${restore.stderr.split('\n').slice(-15).join('\n')}`);
  ok('복원 완료');
}

step('검증');
const counts = pg(['psql', target, '-tAc',
  `SELECT 'actors=' || (SELECT count(*) FROM actors)
       || ' wallets=' || (SELECT count(*) FROM wallets)
       || ' pb_accounts=' || (SELECT count(*) FROM pb_accounts)`,
]);
if (counts.status !== 0) die(`검증 실패\n${counts.stderr}`);
ok(counts.stdout.trim());

// app_users는 컨테이너가 처음 기동할 때 마이그레이션이 만든다. 복제를 먼저
// 하는 순서(권장)에서는 아직 없는 것이 정상이므로 실패로 보지 않는다.
const users = pg(['psql', target, '-tAc', 'SELECT count(*) FROM app_users']);
ok(users.status === 0
  ? `app_users=${users.stdout.trim()} (데모 가입 계정)`
  : 'app_users 없음 — API 첫 기동 시 마이그레이션이 생성합니다');
console.log('\n\x1b[1m완료\x1b[0m — API를 재시작하면 새 상태를 읽습니다:');
console.log(`  node scripts/deploy-aws.mjs --only=app --web-origin=<vercel 주소>`);
