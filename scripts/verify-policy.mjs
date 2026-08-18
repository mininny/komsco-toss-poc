/**
 * VerifyPolicy 실행 래퍼.
 *
 * forge는 환경변수를 프로세스에서 읽으므로 원래는 호출 전에
 * `set -a && . .env && set +a`를 해야 했다. 그 과정을 없애고, 대상 체인을
 * 환경 파일 하나로 고른다.
 *
 *   node scripts/verify-policy.mjs                   # .env      (데브넷)
 *   ENV_FILE=.env.local node scripts/verify-policy.mjs   # 로컬 anvil
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = process.env.ENV_FILE ?? '.env';
const envPath = join(ROOT, envFile);

if (!existsSync(envPath)) {
  console.error(`환경 파일이 없습니다: ${envFile}`);
  if (envFile === '.env.local') console.error('먼저 실행하십시오:  pnpm local:up');
  process.exit(1);
}

const env = { ...process.env };
for (const line of readFileSync(envPath, 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}

if (!env.RPC_URL) {
  console.error(`${envFile}에 RPC_URL이 없습니다`);
  process.exit(1);
}

const r = spawnSync(
  'forge',
  ['script', 'script/VerifyPolicy.s.sol:VerifyPolicy', '--rpc-url', env.RPC_URL],
  { cwd: join(ROOT, 'contracts'), env, stdio: 'inherit' },
);
process.exit(r.status ?? 1);
