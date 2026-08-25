import { randomBytes } from 'node:crypto';
import { pool, q, q1, exec } from '../db/index.ts';
import { hashPassword, normalizeUsername, MIN_PASSWORD, USERNAME_RE } from '../lib/gate.ts';

/**
 * Demo access account management (allowlist).
 *
 *   pnpm users add <username> [password]   omit the password to generate one, printed once
 *   pnpm users list
 *   pnpm users remove <username>
 *   pnpm users grant <username>            allows opening the operator console
 *   pnpm users revoke <username>           revokes operator rights only; the account remains
 *
 * There is no signup screen, so accounts are created only here. Passwords are stored
 * as scrypt hashes alone: miss the printed value and it must be reissued.
 *
 * Operator rights are granted separately. An operator session reads other people's
 * shielded transactions in plaintext and can force recovery and minting, so it does
 * not sit behind the same door as merely opening the demo — attach it to the
 * presenter's own account only.
 *
 * Targeting a deployed DB:
 *
 *   DATABASE_URL="$(node scripts/deploy-aws.mjs --profile sandbox \
 *     --region ap-northeast-1 --print-db-url)" \
 *     ENV_FILE=.env.devnet-pb pnpm users add 홍길동
 *
 * (dotenv does not overwrite already-set environment variables, so DATABASE_URL wins)
 */

const [command, username, password] = process.argv.slice(2);

/** Long enough to resist guessing, short enough to write down */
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
  const rows = await q<{
    username: string;
    is_admin: boolean;
    created_at: Date;
    last_login_at: Date | null;
  }>(`SELECT username, is_admin, created_at, last_login_at FROM app_users ORDER BY created_at`);
  if (!rows.length) {
    console.log('\n  계정이 없습니다 — 아무도 데모에 들어올 수 없습니다.\n');
    return;
  }
  console.log(`\n  ${rows.length}개 계정\n`);
  for (const r of rows) {
    const last = r.last_login_at
      ? new Date(r.last_login_at).toLocaleString('ko-KR')
      : '접속 기록 없음';
    const mark = r.is_admin ? ' [운영자]' : '';
    console.log(
      `  ${r.username.padEnd(24)} 생성 ${new Date(r.created_at).toLocaleDateString('ko-KR')} · ${last}${mark}`,
    );
  }
  console.log('');
}

/** Toggles the operator flag — the account itself is untouched */
async function setAdmin(on: boolean) {
  const name = normalizeUsername(username ?? '');
  if (!name) fail('아이디를 지정하십시오');
  const n = await exec(`UPDATE app_users SET is_admin=$2 WHERE lower(username)=lower($1)`, [
    name,
    on,
  ]);
  if (!n) fail(`${name} 계정이 없습니다`);
  console.log(
    on
      ? `\n  ${name} — 운영자 콘솔을 열 수 있습니다. 다시 로그인해야 적용됩니다.\n`
      : `\n  ${name} — 운영자 권한을 회수했습니다. 다시 로그인해야 적용됩니다.\n`,
  );
}

const grant = () => setAdmin(true);
const revoke = () => setAdmin(false);

async function remove() {
  const name = normalizeUsername(username ?? '');
  if (!name) fail('지울 아이디를 지정하십시오');
  const n = await exec(`DELETE FROM app_users WHERE lower(username)=lower($1)`, [name]);
  console.log(
    n ? `\n  ${name} 삭제됨 — 즉시 접속이 막힙니다.\n` : `\n  ${name} 계정이 없습니다.\n`,
  );
}

function fail(message: string): never {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

const commands: Record<string, () => Promise<void>> = { add, list, remove, grant, revoke };

const run = commands[command ?? ''];
if (!run) {
  console.error('\n  사용법: pnpm users <add|list|remove|grant|revoke> [아이디] [비밀번호]\n');
  process.exit(1);
}

run()
  .then(() => pool.end())
  .catch(async (e) => {
    console.error(e);
    await pool.end().catch(() => {});
    process.exit(1);
  });
