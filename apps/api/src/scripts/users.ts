import { randomBytes } from 'node:crypto';
import { pool, q, q1, exec } from '../db/index.ts';
import { hashPassword, normalizeUsername, MIN_PASSWORD, USERNAME_RE } from '../lib/gate.ts';

/**
 * 데모 접근 계정 관리 (화이트리스트).
 *
 *   pnpm users add <아이디> [비밀번호]     비밀번호를 생략하면 생성해서 한 번만 출력한다
 *   pnpm users list
 *   pnpm users remove <아이디>
 *
 * 가입 화면이 없으므로 계정은 오직 여기서만 만들어진다. 비밀번호는 scrypt
 * 해시로만 저장하므로, 출력된 값을 놓치면 다시 볼 수 없고 재발급해야 한다.
 *
 * 배포된 DB를 대상으로 할 때:
 *
 *   DATABASE_URL="$(node scripts/deploy-aws.mjs --profile sandbox \
 *     --region ap-northeast-1 --print-db-url)" \
 *     ENV_FILE=.env.devnet-pb pnpm users add 홍길동
 *
 * (dotenv는 이미 설정된 환경변수를 덮어쓰지 않으므로 DATABASE_URL이 이긴다)
 */

const [command, username, password] = process.argv.slice(2);

/** 사람이 받아 적을 수 있으면서 추측은 어려운 길이 */
const generatePassword = () => randomBytes(12).toString('base64url');

async function add() {
  const name = normalizeUsername(username ?? '');
  if (!USERNAME_RE.test(name)) {
    fail('아이디는 영문·숫자·. _ - 조합 3~24자여야 합니다');
  }
  const pw = password ?? generatePassword();
  if (pw.length < MIN_PASSWORD) fail(`비밀번호는 ${MIN_PASSWORD}자 이상이어야 합니다`);

  const row = await q1<{ username: string }>(
    `INSERT INTO app_users (username, password_hash) VALUES ($1,$2)
     ON CONFLICT (lower(username)) DO NOTHING
     RETURNING username`,
    [name, await hashPassword(pw)],
  );
  if (!row) fail(`이미 있는 아이디입니다: ${name} (바꾸려면 remove 후 다시 add)`);

  console.log(`\n  아이디    ${row.username}`);
  console.log(`  비밀번호  ${pw}`);
  console.log(`\n  이 비밀번호는 다시 볼 수 없습니다 — 지금 전달하십시오.\n`);
}

async function list() {
  const rows = await q<{ username: string; created_at: Date; last_login_at: Date | null }>(
    `SELECT username, created_at, last_login_at FROM app_users ORDER BY created_at`,
  );
  if (!rows.length) {
    console.log('\n  계정이 없습니다 — 아무도 데모에 들어올 수 없습니다.\n');
    return;
  }
  console.log(`\n  ${rows.length}개 계정\n`);
  for (const r of rows) {
    const last = r.last_login_at
      ? new Date(r.last_login_at).toLocaleString('ko-KR')
      : '접속 기록 없음';
    console.log(`  ${r.username.padEnd(24)} 생성 ${new Date(r.created_at).toLocaleDateString('ko-KR')} · ${last}`);
  }
  console.log('');
}

async function remove() {
  const name = normalizeUsername(username ?? '');
  if (!name) fail('지울 아이디를 지정하십시오');
  const n = await exec(`DELETE FROM app_users WHERE lower(username)=lower($1)`, [name]);
  console.log(n ? `\n  ${name} 삭제됨 — 즉시 접속이 막힙니다.\n` : `\n  ${name} 계정이 없습니다.\n`);
}

function fail(message: string): never {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

const commands: Record<string, () => Promise<void>> = { add, list, remove };

const run = commands[command ?? ''];
if (!run) {
  console.error('\n  사용법: pnpm users <add|list|remove> [아이디] [비밀번호]\n');
  process.exit(1);
}

run()
  .then(() => pool.end())
  .catch(async (e) => {
    console.error(e);
    await pool.end().catch(() => {});
    process.exit(1);
  });
