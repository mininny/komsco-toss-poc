import {
  KRWMockAbi,
  ChakExchangeAbi,
  LocalCurrencyTokenAbi,
  SubsidyTreasuryAbi,
  KYCRegistryAbi,
} from '@chak/shared';
import type { Address } from '@chak/shared';
import { keccak256, toHex } from 'viem';
import { pool, q, q1, exec } from '../db/index.ts';
import { migrate } from '../db/migrate.ts';
import { config } from '../config.ts';
import { krw, lct, exchange, subsidy, kycRegistry } from '../chain/client.ts';
import { submit, resyncNonces } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import { seed } from './seed.ts';
import { logger } from '../lib/logger.ts';

/**
 * demo:reset (spec §2.5) — reset for repeated demo runs.
 *
 * The chain cannot be rewound, so this restores balances to their initial values.
 * Success: the I1 gauge on /admin/metrics reads 0 / 0 / delta 0.
 *
 *   1. Truncate app tables (actors and wallets are kept so addresses stay fixed)
 *   2. Burn all remaining LCT.
 *      LCT in a user's gov wallet cannot be redeemed (NotActiveMerchant), so
 *      forceTransfer moves it to a collection merchant wallet and redeems there.
 *   3. Reset user personal wallet mKRW to the initial value
 *   4. Rebuild the discount budget
 *   5. Refresh KYC / unfreeze
 *   6. Resync relayer nonces
 */
export async function reset(): Promise<void> {
  await migrate();
  await resyncNonces();

  const wallets = await q<{ address: string; kind: string; role: string; slug: string }>(
    `SELECT w.address, w.kind, a.role, a.slug FROM wallets w JOIN actors a ON a.id=w.actor_id
     WHERE a.role IN ('user','merchant')`,
  );
  const govs = wallets.filter((w) => w.kind === 'gov');
  const merchantGovs = govs.filter((w) => w.role === 'merchant');
  const sink = merchantGovs[0]?.address as Address | undefined;

  // A real PB contract cannot be drained by impersonating the pool address.
  // Materialize every owned note back to its policy-approved government wallet
  // before clearing the operation journal.
  if (privacy.kind === 'pb') {
    for (const w of govs) {
      if ((await lct.read.frozen([w.address as Address])) as boolean) {
        await submit({
          relayer: 'operator',
          to: config.addr.lct,
          abi: LocalCurrencyTokenAbi,
          functionName: 'unfreeze',
          args: [w.address as Address],
          label: 'reset:prePbUnfreeze',
        });
      }
      const hidden = await privacy.balanceOf(w.address as Address);
      if (hidden === 0n) continue;
      const pending = await q1<{ operation_key: string }>(
        `SELECT operation_key FROM pb_operations
         WHERE kind='unshield' AND to_addr=$1 AND operation_key LIKE 'reset:pb:%'
           AND status<>'completed' ORDER BY created_at DESC LIMIT 1`,
        [w.address.toLowerCase()],
      );
      const operationKey =
        pending?.operation_key ?? `reset:pb:${w.address.toLowerCase()}:${Date.now()}`;
      await privacy.unshield(w.address as Address, hidden, operationKey);
    }
  }

  // ── 1. Reset app tables ─────────────────────────────────────────
  await exec(`TRUNCATE cancel_requests, payments, qr_codes, redemptions, withdrawals, charges,
              idempotency_keys, state_events, outbox, latency_samples, audit_reads,
              recovery_jobs, shielded_entries, shielded_balances, pb_operations, chain_txs
              RESTART IDENTITY CASCADE`);
  logger.info('app tables truncated');

  // ── 2. Burn all remaining LCT ───────────────────────────────────
  // forceTransfer only allows a frozen source. Unfreeze the destination and all
  // wallets first so the pool drain passes the policy hook, then refreeze just the
  // sources being collected from.
  for (const w of govs) {
    if ((await lct.read.frozen([w.address as Address])) as boolean) {
      await submit({
        relayer: 'operator',
        to: config.addr.lct,
        abi: LocalCurrencyTokenAbi,
        functionName: 'unfreeze',
        args: [w.address as Address],
        label: 'reset:preUnfreeze',
      });
    }
  }

  // 2a. Withdraw pool LCT to the collection wallet instead of the original owners
  const poolBal = (await lct.read.balanceOf([config.addr.privacyPool])) as bigint;
  if (poolBal > 0n && sink && privacy.kind === 'mock') {
    await submit({
      relayer: 'pbRelayer',
      to: config.addr.lct,
      abi: LocalCurrencyTokenAbi,
      functionName: 'transfer',
      args: [sink, poolBal],
      label: 'reset:unshield',
    });
    logger.info({ amount: String(poolBal) }, 'pool drained to sink merchant');
  } else if (poolBal > 0n && privacy.kind === 'pb') {
    throw new Error(
      `PB pool still holds ${poolBal} LCT after account unshield; check PB fees/in-flight notes`,
    );
  }

  // 2b. Collect each wallet's public LCT into the collection wallet
  for (const w of govs) {
    const bal = (await lct.read.balanceOf([w.address as Address])) as bigint;
    if (bal === 0n || w.address === sink) continue;
    await submit({
      relayer: 'operator',
      to: config.addr.lct,
      abi: LocalCurrencyTokenAbi,
      functionName: 'freeze',
      args: [w.address as Address],
      label: 'reset:freeze',
    });
    await submit({
      relayer: 'operator',
      to: config.addr.lct,
      abi: LocalCurrencyTokenAbi,
      functionName: 'forceTransfer',
      args: [w.address as Address, sink!, bal, 'demo reset'],
      label: 'reset:forceTransfer',
    });
  }

  // 2c. Redeem everything from the collection wallet: LCT burned, mKRW received
  if (sink) {
    const bal = (await lct.read.balanceOf([sink])) as bigint;
    if (bal > 0n) {
      await submit({
        relayer: 'relayerA',
        to: config.addr.exchange,
        abi: ChakExchangeAbi,
        functionName: 'redeem',
        args: [sink, bal, keccak256(toHex(`reset-${Date.now()}`))],
        label: 'reset:redeem',
      });
      logger.info({ amount: String(bal) }, 'LCT burned');
    }
  }

  // ── 3-4. Reset mKRW balances ────────────────────────────────────
  for (const w of wallets) {
    const target = w.kind === 'personal' && w.role === 'user' ? config.demo.initialMkrw : 0n;
    const bal = (await krw.read.balanceOf([w.address as Address])) as bigint;
    if (bal > target) {
      await submit({
        relayer: 'operator',
        to: config.addr.krw,
        abi: KRWMockAbi,
        functionName: 'burnFrom',
        args: [w.address as Address, bal - target],
        label: 'reset:burn',
      });
    } else if (bal < target) {
      await submit({
        relayer: 'operator',
        to: config.addr.krw,
        abi: KRWMockAbi,
        functionName: 'mint',
        args: [w.address as Address, target - bal],
        label: 'reset:mint',
      });
    }
  }

  // Rebuild the discount budget
  const budget = (await subsidy.read.available()) as bigint;
  if (budget < config.demo.subsidyBudget) {
    const need = config.demo.subsidyBudget - budget;
    const opAddr = config.addr.operator;
    await submit({
      relayer: 'operator',
      to: config.addr.krw,
      abi: KRWMockAbi,
      functionName: 'mint',
      args: [opAddr, need],
      label: 'reset:mintBudget',
    });
    await submit({
      relayer: 'operator',
      to: config.addr.krw,
      abi: KRWMockAbi,
      functionName: 'approve',
      args: [config.addr.subsidy, need],
      label: 'reset:approve',
    });
    await submit({
      relayer: 'operator',
      to: config.addr.subsidy,
      abi: SubsidyTreasuryAbi,
      functionName: 'fund',
      args: [need],
      label: 'reset:fund',
    });
  }

  // ── 5. Refresh KYC / unfreeze ───────────────────────────────────
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 365 * 24 * 3600);
  for (const w of govs) {
    if (w.role === 'user') {
      const valid = (await kycRegistry.read.isValid([w.address as Address])) as boolean;
      if (!valid) {
        await submit({
          relayer: 'operator',
          to: config.addr.kyc,
          abi: KYCRegistryAbi,
          functionName: 'setKYC',
          args: [w.address as Address, expiry],
          label: 'reset:kyc',
        });
      }
    }
    const frozen = (await lct.read.frozen([w.address as Address])) as boolean;
    if (frozen) {
      await submit({
        relayer: 'operator',
        to: config.addr.lct,
        abi: LocalCurrencyTokenAbi,
        functionName: 'unfreeze',
        args: [w.address as Address],
        label: 'reset:unfreeze',
      });
    }
  }

  // ── 6. Clean up runtime-created accounts ────────────────────────
  //
  // Accounts created from the login screen (slug: user-xxxxxx / merchant-xxxxxx)
  // accumulate across repeated demos. Balances were already collected above, so
  // deleting the registry entries here returns the login list to the 9 personas.
  // Seed accounts have no hyphen in their slug, so the pattern separates them safely.
  const removed = await exec(
    `DELETE FROM actors WHERE slug LIKE 'user-%' OR slug LIKE 'merchant-%'`,
  );
  if (removed > 0) logger.info({ removed }, 'runtime-created actors removed');
  await exec(
    `DELETE FROM pb_accounts p
     WHERE NOT EXISTS (
       SELECT 1 FROM wallets w WHERE w.kind='gov' AND lower(w.address)=p.owner
     )`,
  );

  // ── 7. Reseed and verify ────────────────────────────────────────
  await seed();

  const [collateral, issued] = await Promise.all([
    exchange.read.collateral() as Promise<bigint>,
    exchange.read.issued() as Promise<bigint>,
  ]);
  const shielded = await privacy.totalShielded();

  logger.info(
    { collateral: String(collateral), issued: String(issued), shielded: String(shielded) },
    'reset complete',
  );

  if (collateral !== issued) {
    throw new Error(`I1 violated after reset: ${collateral} != ${issued}`);
  }
  console.log(`\n✓ reset 완료 — I1 담보 ${collateral} == 발행 ${issued} (delta 0)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  reset()
    .then(() => pool.end())
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
