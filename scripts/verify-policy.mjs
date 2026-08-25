/**
 * VerifyPolicy runner.
 *
 * forge reads env vars off the process, which used to require
 * `set -a && . .env && set +a` before every call. This drops that step and picks
 * the target chain with a single env file.
 *
 *   node scripts/verify-policy.mjs                   # .env      (devnet)
 *   ENV_FILE=.env.local node scripts/verify-policy.mjs   # local anvil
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
