/**
 * 로컬 체인 기동 — 데브넷 없이 전 플로우를 돌린다.
 *
 *   anvil 기동 → 컨트랙트 6종 배포 → 시딩 → .env.local 작성
 *
 * 왜 되는가: `.env`의 니모닉이 anvil 기본 니모닉(test…junk)과 같다. 게다가 D1
 * 모델에서 트랜잭션을 제출하는 주소는 idx 0–5(배포자·운영자·릴레이어·풀·감사자)
 * 뿐이고, 사용자·가맹점 지갑은 토큰을 보유만 한다. anvil이 기본으로 채워 주는
 * 10개 계정으로 충분하다.
 *
 * 데브넷과 다른 점은 **시퀀서 허용 목록이 없다**는 것뿐이다(anvil은 누구나 제출
 * 가능). 그 정책은 spec §2.2 Q0에서 실측으로 확인됐고, 나머지 온체인 정책은
 * 전부 컨트랙트 훅에 있으므로 로컬에서도 동일하게 동작한다.
 *
 *   node scripts/local-chain.mjs          # 기동 + 배포 + 시딩
 *   node scripts/local-chain.mjs --stop   # anvil 종료
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PID_FILE = join(ROOT, '.anvil.pid');
const LOG_FILE = join(ROOT, '.anvil.log');
const ENV_LOCAL = join(ROOT, '.env.local');

const PORT = Number(process.env.ANVIL_PORT ?? 8545);
const RPC = `http://127.0.0.1:${PORT}`;
// 데브넷과 같은 chainId·블록타임을 써서 지연 특성까지 비슷하게 맞춘다 (spec §2.1)
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 420120181);
const BLOCK_TIME = Number(process.env.ANVIL_BLOCK_TIME ?? 1);

const sh = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { encoding: 'utf8', cwd: ROOT, ...opts });

// ─── 종료 ────────────────────────────────────────────────────────────

function stop() {
  if (!existsSync(PID_FILE)) return console.log('anvil이 실행 중이 아닙니다');
  const pid = Number(readFileSync(PID_FILE, 'utf8').trim());
  try {
    process.kill(pid, 'SIGTERM');
    console.log(`anvil 종료 (pid ${pid})`);
  } catch {
    console.log('anvil 프로세스가 이미 없습니다');
  }
  unlinkSync(PID_FILE);
}

if (process.argv.includes('--stop')) {
  stop();
  process.exit(0);
}

// ─── 1. anvil ────────────────────────────────────────────────────────

async function rpcUp() {
  try {
    const r = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: AbortSignal.timeout(1500),
    });
    const j = await r.json();
    return parseInt(j.result, 16);
  } catch {
    return null;
  }
}

const running = await rpcUp();
if (running !== null) {
  if (running !== CHAIN_ID) {
    console.error(
      `:${PORT}에 chainId ${running}인 다른 체인이 이미 떠 있습니다 (기대 ${CHAIN_ID}).\n` +
        `종료 후 다시 시도하십시오:  node scripts/local-chain.mjs --stop`,
    );
    process.exit(1);
  }
  console.log(`anvil 재사용 (chainId ${running}, ${RPC})`);
} else {
  const out = openSync(LOG_FILE, 'a');
  const child = spawn(
    'anvil',
    [
      '--port', String(PORT),
      '--chain-id', String(CHAIN_ID),
      '--block-time', String(BLOCK_TIME),
      '--mnemonic', 'test test test test test test test test test test test junk',
      // 사용자·가맹점 지갑(idx 10–27)까지 파생해 둔다. 가스는 필요 없지만
      // cast 등으로 조회할 때 편하다.
      '--accounts', '30',
    ],
    { cwd: ROOT, detached: true, stdio: ['ignore', out, out] },
  );
  child.unref();
  writeFileSync(PID_FILE, String(child.pid));

  process.stdout.write('anvil 기동 중');
  let ok = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    ok = await rpcUp();
    if (ok !== null) break;
    process.stdout.write('.');
  }
  console.log('');
  if (ok === null) {
    console.error(`anvil이 뜨지 않았습니다. 로그: ${LOG_FILE}`);
    process.exit(1);
  }
  console.log(`anvil 기동 완료 — chainId ${ok}, ${RPC}, 블록타임 ${BLOCK_TIME}s (pid ${child.pid})`);
}

// ─── 2. 배포 ─────────────────────────────────────────────────────────

const baseEnv = readFileSync(join(ROOT, '.env'), 'utf8');
if (!existsSync(join(ROOT, '.env'))) {
  console.error('.env가 필요합니다 (키·데모 파라미터를 그대로 재사용합니다)');
  process.exit(1);
}

/** .env를 파싱해 배포 스크립트에 넘길 환경을 만든다 */
function parseEnv(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

const env = { ...process.env, ...parseEnv(baseEnv), RPC_URL: RPC, CHAIN_ID: String(CHAIN_ID) };

console.log('\n컨트랙트 배포 중…');
const deploy = sh(
  'forge',
  ['script', 'script/Deploy.s.sol:Deploy', '--rpc-url', RPC, '--broadcast', '--slow'],
  { cwd: join(ROOT, 'contracts'), env },
);
if (deploy.status !== 0) {
  console.error(deploy.stdout || '');
  console.error(deploy.stderr || '');
  process.exit(1);
}

const addrs = {};
for (const key of ['ADDR_KRW', 'ADDR_KYC', 'ADDR_MERCHANT', 'ADDR_LCT', 'ADDR_SUBSIDY', 'ADDR_EXCHANGE']) {
  const m = deploy.stdout.match(new RegExp(`${key}=(0x[0-9a-fA-F]{40})`));
  if (!m) {
    console.error(`배포 출력에서 ${key}를 찾지 못했습니다`);
    console.error(deploy.stdout);
    process.exit(1);
  }
  addrs[key] = m[1];
  console.log(`  ${key}=${m[1]}`);
}

// ─── 3. .env.local ───────────────────────────────────────────────────

let localEnv = baseEnv;
const put = (key, value) => {
  const re = new RegExp(`^${key}=.*$`, 'm');
  localEnv = re.test(localEnv) ? localEnv.replace(re, `${key}=${value}`) : `${localEnv}\n${key}=${value}`;
};

put('RPC_URL', RPC);
put('CHAIN_ID', String(CHAIN_ID));
put('EXPLORER_URL', ''); // 로컬 체인에는 익스플로러가 없다
for (const [k, v] of Object.entries(addrs)) put(k, v);
// 은닉 기장은 체인 상태와 1:1이므로 DB를 분리한다 (I3가 깨지지 않도록)
put('DATABASE_URL', 'postgres://chak:chak@localhost:5433/chak_local');

localEnv =
  `# 자동 생성 — scripts/local-chain.mjs\n` +
  `# 로컬 anvil 체인용 설정. .env(데브넷)는 건드리지 않는다.\n` +
  `# 사용: ENV_FILE=.env.local pnpm api\n\n` +
  localEnv;

writeFileSync(ENV_LOCAL, localEnv);
console.log(`\n.env.local 작성 완료`);

// ─── 4. 시딩 ─────────────────────────────────────────────────────────

console.log('\n온체인 시딩 중 (명부·linkedPayer·온램프·예산·permit)…');
const seedEnv = { ...env, ...addrs };
const seed = sh(
  'forge',
  ['script', 'script/Seed.s.sol:Seed', '--rpc-url', RPC, '--broadcast', '--slow'],
  { cwd: join(ROOT, 'contracts'), env: seedEnv },
);
if (seed.status !== 0) {
  console.error(seed.stdout || '');
  console.error(seed.stderr || '');
  process.exit(1);
}
const budget = seed.stdout.match(/subsidy budget = (\d+)/)?.[1];
const i1 = seed.stdout.match(/I1 collateral=(\d+) issued=(\d+)/);
console.log(`  할인 예산 ${Number(budget ?? 0).toLocaleString()}`);
console.log(`  I1  담보 ${i1?.[1] ?? '?'} == 발행 ${i1?.[2] ?? '?'}`);

// ─── 5. DB 초기화 + 페르소나 시딩 ────────────────────────────────────
//
// 체인만 새로 띄우고 DB를 두면 은닉 기장(shielded_balances)이 옛 체인 상태를
// 가리켜 I3(풀 보유 == 은닉 잔액 합)가 즉시 깨진다. 둘은 항상 같이 초기화한다.

console.log('\nDB 초기화 + 페르소나 시딩…');
const apiEnv = { ...process.env, ENV_FILE: '.env.local' };

const migrate = sh('pnpm', ['--filter', '@chak/api', 'migrate'], {
  env: { ...apiEnv, RESET_DB: '1' },
});
if (migrate.status !== 0) {
  console.error(migrate.stdout || '');
  console.error(migrate.stderr || '');
  console.error(
    '\nDB 초기화 실패. API가 떠 있으면 DROP DATABASE가 막힙니다 — 먼저 API를 종료하십시오.',
  );
  process.exit(1);
}

const seedDb = sh('pnpm', ['--filter', '@chak/api', 'seed'], { env: apiEnv });
if (seedDb.status !== 0) {
  console.error(seedDb.stdout || '');
  console.error(seedDb.stderr || '');
  process.exit(1);
}
console.log('  DB 준비 완료 (chak_local)');

// ─── 안내 ────────────────────────────────────────────────────────────

console.log(`
로컬 체인 준비 완료 — 체인·DB 모두 초기 상태입니다.

  API + 앱       ENV_FILE=.env.local pnpm dev
  전 플로우 검증  pnpm local:e2e
  정책 차단 검증  pnpm local:verify-policy
  종료           pnpm local:down
`);
