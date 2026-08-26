#!/usr/bin/env node
/**
 * Registers merchant payout wallets in MerchantRegistry.
 *
 * A payout now unshields and redeems at 출금 지갑 (domain/settlement.ts), and both
 * gates demand a registry entry: LCT._checkParty, to receive the LCT unshielded
 * there, and ChakExchange.redeem's isActive. Seed.s.sol does this for new
 * environments; this script does it for one already seeded, without the seed's
 * other side effects — it would also top user mKRW and the subsidy budget back up
 * to their initial values, which on a live demo is not what anyone asked for.
 *
 *   node scripts/register-payout-wallets.mjs --env-file .env.devnet-pb            # dry run
 *   node scripts/register-payout-wallets.mjs --env-file .env.devnet-pb --confirm
 *
 * Idempotent: an address already active is skipped, so a partial run resumes.
 *
 * Note this is a public, permanent record. register() writes regionCode and
 * businessCode into a public mapping, so 출금 지갑 becomes publicly linkable to the
 * same merchant as 가맹점 지갑. setStatus can deactivate an entry later, but it
 * cannot unpublish it.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import pg from 'pg';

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

const REGISTRY_ABI = [
  {
    name: 'isActive',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'bool' }],
  },
  {
    name: 'register',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'account', type: 'address' },
      { name: 'regionCode', type: 'uint16' },
      { name: 'businessCode', type: 'uint16' },
    ],
    outputs: [],
  },
];

const chain = defineChain({
  id: Number(env.CHAIN_ID),
  name: 'chak',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [env.RPC_URL] } },
});
const publicClient = createPublicClient({ chain, transport: http(env.RPC_URL) });
const operator = privateKeyToAccount(env.OPERATOR_PK);
const wallet = createWalletClient({ account: operator, chain, transport: http(env.RPC_URL) });

// The registry stores a business code per merchant; reuse each merchant's own so the
// payout wallet is not filed under a category its sales never came from.
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const { rows } = await db.query(
  `SELECT a.slug, a.display_name, a.business_code,
          MAX(CASE WHEN w.kind='personal' THEN w.address END) AS payout
   FROM actors a JOIN wallets w ON w.actor_id=a.id
   WHERE a.role='merchant' GROUP BY a.slug, a.display_name, a.business_code ORDER BY a.slug`,
);
await db.end();

const region = Number(env.DEMO_REGION_CODE);
console.log(`\nMerchantRegistry ${env.ADDR_MERCHANT}  ·  region ${region}  ·  ${envFile}`);
console.log(confirm ? '' : '\n  DRY RUN — pass --confirm to send transactions\n');

let sent = 0;
for (const m of rows) {
  const active = await publicClient.readContract({
    address: env.ADDR_MERCHANT,
    abi: REGISTRY_ABI,
    functionName: 'isActive',
    args: [m.payout],
  });
  const label = `${m.slug.padEnd(10)} ${String(m.display_name).padEnd(8)} ${m.payout}`;
  if (active) {
    console.log(`  skip      ${label}  (already active)`);
    continue;
  }
  if (!confirm) {
    console.log(`  would register ${label}  biz=${m.business_code}`);
    continue;
  }
  const hash = await wallet.writeContract({
    address: env.ADDR_MERCHANT,
    abi: REGISTRY_ABI,
    functionName: 'register',
    args: [m.payout, region, Number(m.business_code)],
  });
  const rc = await publicClient.waitForTransactionReceipt({ hash });
  console.log(`  registered ${label}  biz=${m.business_code}  ${rc.status}  ${hash}`);
  sent++;
}
console.log(`\n${confirm ? `${sent} registered` : 'dry run complete'}\n`);
