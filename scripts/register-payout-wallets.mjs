#!/usr/bin/env node
/**
 * Registers merchant payout wallets in MerchantRegistry.
 *
 * A payout unshields and redeems at 출금 지갑 (domain/settlement.ts), and both
 * gates demand a registry entry: LCT._checkParty, to receive the LCT unshielded
 * there, and ChakExchange.redeem's isActive. Seed.s.sol does this for new
 * environments; this script does it for one already seeded, without the seed's
 * other effects — that would also top user mKRW and the subsidy budget back to
 * their initial values, which is not something to do quietly to a live demo.
 *
 *   node scripts/register-payout-wallets.mjs --env-file .env.devnet-pb            # dry run
 *   node scripts/register-payout-wallets.mjs --env-file .env.devnet-pb --confirm
 *
 * Idempotent: an address already active is skipped, so a partial run resumes.
 *
 * Addresses derive the same way Seed.s.sol derives them — payout at
 * MERCHANT_BASE + 2j, settlement at +2j+1 — so the two cannot drift apart.
 *
 * This writes a public, permanent record. register() stores regionCode and
 * businessCode in a public mapping, so 출금 지갑 becomes publicly linkable to the
 * same merchant as 가맹점 지갑. setStatus can deactivate an entry later; nothing
 * can unpublish it.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => {
  const eq = process.argv.find((a) => a.startsWith(`--${n}=`));
  if (eq) return eq.slice(n.length + 3);
  const i = process.argv.indexOf(`--${n}`);
  const nx = i === -1 ? null : process.argv[i + 1];
  return nx && !nx.startsWith('--') ? nx : d;
};
const confirm = process.argv.includes('--confirm');
const envFile = arg('env-file', '.env.devnet-pb');

const env = Object.fromEntries(
  readFileSync(join(ROOT, envFile), 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.trim().startsWith('#') && l.includes('='))
    .map((l) => {
      const i = l.indexOf('=');
      return [
        l.slice(0, i).trim(),
        l
          .slice(i + 1)
          .trim()
          .replace(/^["']|["']$/g, ''),
      ];
    }),
);

for (const k of ['RPC_URL', 'ADDR_MERCHANT', 'OPERATOR_PK', 'WALLET_MNEMONIC']) {
  if (!env[k]) die(`${envFile}에 ${k}이(가) 없습니다`);
}

function die(msg) {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
}

/** Never let the operator key reach stdout, including on a cast failure. */
function cast(args, { secret } = {}) {
  const r = spawnSync('cast', args, { encoding: 'utf8' });
  if (r.status !== 0) {
    const scrub = (s) =>
      secret
        ? String(s ?? '')
            .split(secret)
            .join('<redacted>')
        : String(s ?? '');
    die(`cast ${args[0]} 실패\n  ${scrub(r.stderr).trim().split('\n').slice(0, 4).join('\n  ')}`);
  }
  return r.stdout.trim();
}

const RPC = env.RPC_URL;
const REG = env.ADDR_MERCHANT;
const region = String(Number(env.DEMO_REGION_CODE ?? 11110));
const base = Number(env.WALLET_INDEX_MERCHANT_BASE ?? 20);
const count = Number(env.DEMO_MERCHANT_COUNT ?? 4);
// Same order Seed.s.sol uses: grocery, butcher, salon, pharmacy
const BIZ = [5100, 5200, 7200, 5910];

console.log(`\n  MerchantRegistry ${REG}`);
console.log(`  region ${region} · ${count} merchants · ${envFile}`);
if (!confirm) console.log('\n  DRY RUN — 실제로 보내려면 --confirm 을 붙이십시오');
console.log('');

let sent = 0;
for (let j = 0; j < count; j++) {
  const payout = cast([
    'wallet',
    'address',
    '--mnemonic',
    env.WALLET_MNEMONIC,
    '--mnemonic-index',
    String(base + 2 * j),
  ]);
  const active = cast(['call', REG, 'isActive(address)(bool)', payout, '--rpc-url', RPC]);
  const label = `merchant${j + 1}  ${payout}  biz=${BIZ[j]}`;

  if (active === 'true') {
    console.log(`  skip        ${label}  (이미 등록됨)`);
    continue;
  }
  if (!confirm) {
    console.log(`  would add   ${label}`);
    continue;
  }
  cast(
    [
      'send',
      REG,
      'register(address,uint16,uint16)',
      payout,
      region,
      String(BIZ[j]),
      '--rpc-url',
      RPC,
      '--private-key',
      env.OPERATOR_PK,
    ],
    { secret: env.OPERATOR_PK },
  );
  const now = cast(['call', REG, 'isActive(address)(bool)', payout, '--rpc-url', RPC]);
  console.log(`  registered  ${label}  active=${now}`);
  sent++;
}
console.log(`\n  ${confirm ? `${sent}건 등록 완료` : 'dry run 완료'}\n`);
