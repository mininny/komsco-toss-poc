import { pool, exec, q1 } from '../db/index.ts';
import { migrate } from '../db/migrate.ts';
import { config, USER_NAMES, MERCHANT_NAMES, MERCHANT_BIZ_CODES } from '../config.ts';
import { userWallets, merchantWallets, encryptKey } from '../chain/keystore.ts';
import { privacy } from '../privacy/index.ts';
import { lct } from '../chain/client.ts';
import { logger } from '../lib/logger.ts';

/**
 * Demo seeding — 5 rotating users plus 4 merchants (spec §2.5, D11).
 *
 * On-chain registration (KYC, registry, permit) is handled by
 * contracts/script/Seed.s.sol. This script registers personas and wallets in the
 * backend DB and syncs existing on-chain public LCT balances into the shielded ledger.
 */
export async function seed(): Promise<void> {
  await migrate();

  for (let k = 0; k < config.demo.userCount; k++) {
    const w = userWallets(k);
    await upsertActor({
      slug: `user${k + 1}`,
      role: 'user',
      displayName: USER_NAMES[k] ?? `사용자${k + 1}`,
      regionCode: config.demo.regionCode,
      businessCode: null,
      personal: w.personal,
      gov: w.gov,
    });
  }

  for (let j = 0; j < config.demo.merchantCount; j++) {
    const w = merchantWallets(j);
    await upsertActor({
      slug: `merchant${j + 1}`,
      role: 'merchant',
      displayName: MERCHANT_NAMES[j] ?? `가맹점${j + 1}`,
      regionCode: config.demo.regionCode,
      businessCode: MERCHANT_BIZ_CODES[j] ?? null,
      personal: w.personal,
      gov: w.gov,
    });
  }

  await upsertActor({
    slug: 'admin',
    role: 'admin',
    displayName: '조폐공사 운영자',
    regionCode: null,
    businessCode: null,
    personal: {
      address: config.addr.operator,
      privateKey: config.keys.operator,
      path: 'env',
      index: -1,
    },
    gov: { address: config.addr.auditor, privateKey: config.keys.auditor, path: 'env', index: -2 },
  });

  await syncShieldedFromChain();
  logger.info('seed complete');
}

async function upsertActor(a: {
  slug: string;
  role: 'user' | 'merchant' | 'admin';
  displayName: string;
  regionCode: number | null;
  businessCode: number | null;
  personal: { address: string; privateKey: string; path: string; index: number };
  gov: { address: string; privateKey: string; path: string; index: number };
}) {
  const row = await q1<{ id: string }>(
    `INSERT INTO actors (role, display_name, slug, region_code, business_code)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (slug) DO UPDATE SET display_name=EXCLUDED.display_name
     RETURNING id`,
    [a.role, a.displayName, a.slug, a.regionCode, a.businessCode],
  );
  const actorId = row!.id;

  for (const [kind, w] of [
    ['personal', a.personal],
    ['gov', a.gov],
  ] as const) {
    await exec(
      `INSERT INTO wallets (actor_id, kind, address, hd_path, enc_key)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (actor_id, kind) DO UPDATE
         SET address=EXCLUDED.address, hd_path=EXCLUDED.hd_path, enc_key=EXCLUDED.enc_key`,
      [actorId, kind, w.address, w.path, JSON.stringify(encryptKey(w.privateKey as `0x${string}`))],
    );
  }
  await exec(
    `INSERT INTO provisioning_jobs (actor_id, status) VALUES ($1,'completed')
     ON CONFLICT (actor_id) DO UPDATE SET status='completed', updated_at=now()`,
    [actorId],
  );
}

/**
 * Moves gov wallets that already hold on-chain LCT into the shielded ledger,
 * clearing public balances left by Seed.s.sol smoke charges into a clean demo start.
 *
 * Merchant payout wallets get a pool account too. A redemption now opens with a
 * shielded transfer 가맹점 지갑 → 출금 지갑, and the recipient of a pool transfer
 * needs an account to hold the note.
 */
async function syncShieldedFromChain(): Promise<void> {
  const rows = await pool.query<{ address: string }>(
    `SELECT w.address FROM wallets w JOIN actors a ON a.id=w.actor_id
     WHERE w.kind='gov' AND a.role IN ('user','merchant')`,
  );
  for (const r of rows.rows) {
    await privacy.registerAccount(r.address as `0x${string}`);
    const open = (await lct.read.balanceOf([r.address as `0x${string}`])) as bigint;
    if (open > 0n) {
      logger.info({ address: r.address, amount: String(open) }, 'shielding pre-existing LCT');
      await privacy.shield(r.address as `0x${string}`, open, `seed:${r.address}:shield`);
    }
  }

  // Payout wallets receive the pool transfer that opens a redemption, so they need
  // an account. Nothing is shielded here — LCT only ever passes through on its way
  // out, and it is burned in the same request.
  const payouts = await pool.query<{ address: string }>(
    `SELECT w.address FROM wallets w JOIN actors a ON a.id=w.actor_id
     WHERE w.kind='personal' AND a.role='merchant'`,
  );
  for (const r of payouts.rows) {
    await privacy.registerAccount(r.address as `0x${string}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seed()
    .then(() => pool.end())
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
