import { keccak256, toHex } from 'viem';
import { ChakExchangeAbi, KRWMockAbi, payoutLimits } from '@chak/shared';
import { q1, exec } from '../db/index.ts';
import { config } from '../config.ts';
import { submit, toChainRevert, ChainPending, ChainRevert } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import { transition, fail } from '../lib/machine.ts';
import { AppError, mapContractError, isAlreadyProcessed } from '../lib/errors.ts';
import { publishBoth, topics } from '../realtime/sse.ts';
import { loadActor } from '../lib/auth.ts';
import { krw, publicClient } from '../chain/client.ts';
import { awaitHead, confirmedHead, confirmedHeadIsFresh } from '../chain/head.ts';
import { crashPoint } from '../lib/chaos.ts';
import { logger } from '../lib/logger.ts';
import { OPEN_CANCEL_STATUSES } from './cancel.ts';

/**
 * Redemption / withdrawal (spec §4.3, §4.4, §10.4)
 *
 * Redemption has two destinations, chosen by the caller:
 *
 *   settlement  created → unshield_submitted → unshielded → redeem_submitted
 *                       → completed
 *               Unshields and burns at 가맹점 지갑, so the won stay where a refund
 *               can still reach them (cancel.resolveBranch S3). This is /redemptions.
 *
 *   payout      created → send_submitted → sent → unshield_submitted → unshielded
 *                       → redeem_submitted → completed
 *               Moves the sale inside the pool to 출금 지갑 first — invisible from
 *               outside — then unshields and burns there, so redeem pays the won
 *               straight into the payout wallet and no transfer leg is needed.
 *               This is /merchant/payouts, the 출금하기 button.
 *
 * Withdrawal: created → submitted → completed
 *   Only for won an older payout left in the settlement wallet; the payout path
 *   never puts any there.
 *
 * What the payout hop costs: to receive LCT and to redeem, 출금 지갑 must be a
 * registered active merchant (LCT._checkParty and ChakExchange.redeem), and
 * registration publishes region and business code. The two addresses are
 * therefore publicly linkable — the shielded hop hides which sales made up the
 * amount, not whose amount it is. Being allowed to redeem is exactly what marks
 * an address as a merchant, so no weaker credential opens it.
 */

// ─── Soft hold (spec §5.4, D6) ──────────────────────────────────────
// Subtracts still-open cancel amounts from what can be paid out. Not an operator
// collateral reserve — only a reordering of the merchant's own funds.

export async function pendingCancelTotal(merchantId: string): Promise<bigint> {
  const r = await q1<{ sum: string }>(
    `SELECT COALESCE(SUM(amount),0)::text AS sum FROM cancel_requests
     WHERE merchant_id=$1 AND status = ANY($2)`,
    [merchantId, [...OPEN_CANCEL_STATUSES]],
  );
  return BigInt(r?.sum ?? '0');
}

export async function merchantSummary(merchantId: string) {
  const m = await loadActor(merchantId);

  // The node may not have seen the block just confirmed (chain/head.ts).
  //
  // Payout re-reads this summary the moment the redemption receipt lands. On a
  // replica that has not caught up, the settlement wallet reads at its
  // pre-redemption balance and the withdrawal gate then rejects money it just
  // created — the redemption is already on-chain, so the KRW is stranded in the
  // settlement wallet. Amounts are computed to land exactly, so one stale block
  // is enough to trip it.
  //
  // Same wait preflight does before simulating. Skipped when the watermark is stale
  // (nothing confirmed recently), so ordinary reads pay no extra round-trip.
  if (confirmedHeadIsFresh()) {
    await awaitHead(() => publicClient.getBlockNumber({ cacheTime: 0 }), confirmedHead(), {
      timeoutMs: 2_000,
    });
  }

  const [shielded, openLct, mkrw, personalMkrw, hold, pendingCount] = await Promise.all([
    privacy.balanceOf(m.gov),
    (async () => {
      const { lct } = await import('../chain/client.ts');
      return (await lct.read.balanceOf([m.gov])) as bigint;
    })(),
    krw.read.balanceOf([m.gov]) as Promise<bigint>,
    // What actually sits in the payout wallet. The merchant app's payout-wallet
    // field used to show the settlement wallet's KRW, so it reset to zero after
    // every withdrawal.
    krw.read.balanceOf([m.personal]) as Promise<bigint>,
    config.app.cancelSoftHold ? pendingCancelTotal(merchantId) : Promise.resolve(0n),
    q1<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM cancel_requests
       WHERE merchant_id=$1 AND status='pending_approval'`,
      [merchantId],
    ),
  ]);

  const totalLct = shielded + openLct;
  const lim = payoutLimits(totalLct, mkrw, hold);

  return {
    unsettledLct: String(totalLct),
    shieldedLct: String(shielded),
    settledMkrw: String(mkrw),
    payoutMkrw: String(personalMkrw),
    softHold: String(hold),
    redeemable: String(lim.redeemable),
    withdrawable: String(lim.withdrawable),
    payoutable: String(lim.payoutable),
    pendingApprovals: Number(pendingCount?.n ?? '0'),
  };
}

/**
 * Name the actual reason a payout was blocked.
 *
 * Cancel-hold and plain insufficient balance used to share one code, so merchants
 * with no open cancels were told to wait for an approval that would never come.
 *
 * The test is whether it would have succeeded without the hold. `withoutHold` is the
 * ceiling before the soft hold is subtracted (LCT balance for redemption,
 * settlement-wallet KRW for withdrawal); if it covers the request, the hold blocked it.
 */
export function payoutBlocked(
  withoutHold: bigint,
  amount: bigint,
  detail: Record<string, string>,
): AppError {
  return withoutHold >= amount
    ? new AppError('AMOUNT_HELD_BY_PENDING_CANCEL', 409, detail)
    : new AppError('INSUFFICIENT_BALANCE', 409, detail);
}

// ─── Redemption ─────────────────────────────────────────────────────

export type RedemptionDestination = 'settlement' | 'payout';

export async function createRedemption(
  merchantId: string,
  amount: bigint,
  requestedId?: string,
  destination: RedemptionDestination = 'settlement',
) {
  if (requestedId) {
    const existing = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [requestedId]);
    if (existing) {
      if (existing.merchant_id !== merchantId || BigInt(existing.amount) !== amount) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      await resumeRedemption(existing.id);
      return presentRedemption(
        (await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [existing.id]))!,
      );
    }
  }
  const s = await merchantSummary(merchantId);
  if (BigInt(s.redeemable) < amount) {
    // Without the hold, the redemption ceiling is the whole LCT balance
    throw payoutBlocked(BigInt(s.unsettledLct), amount, {
      redeemable: s.redeemable,
      softHold: s.softHold,
      requested: String(amount),
    });
  }

  const id = requestedId ?? crypto.randomUUID();
  const row = await q1<{ id: string }>(
    `INSERT INTO redemptions (id, merchant_id, amount, status, onchain_ref, destination)
     VALUES ($1,$2,$3,'created',$4,$5) RETURNING id`,
    [id, merchantId, String(amount), keccak256(toHex(id)), destination],
  );
  const createdId = row!.id;

  await resumeRedemption(createdId);
  const out = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [createdId]);
  return presentRedemption(out!);
}

export async function resumeRedemption(id: string): Promise<void> {
  let r = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [id]);
  if (!r || ['completed', 'failed'].includes(r.status)) return;
  const m = await loadActor(r.merchant_id);
  const amount = BigInt(r.amount);
  const started = Date.now();

  // Where the swap happens. 'payout' hops inside the pool to 출금 지갑 first and
  // burns there, so the won arrive already withdrawn; 'settlement' burns at
  // 가맹점 지갑 as before, leaving won a refund can still reach (cancel S3).
  const toPayout = r.destination === 'payout';
  const target = toPayout ? m.personal : m.gov;

  // 1) Move the sale inside the pool: 가맹점 지갑 → 출금 지갑, still shielded.
  //    Nothing about this reaches the chain; only the auditor sees it.
  if (r.status === 'created') {
    if (!toPayout) {
      const { lct } = await import('../chain/client.ts');
      const openLct = (await lct.read.balanceOf([m.gov])) as bigint;
      const toUnshield = amount > openLct ? amount - openLct : 0n;
      const shielded = await privacy.balanceOf(m.gov);
      if (shielded < toUnshield) {
        await fail('redemptions', id, 'created', 'INSUFFICIENT_BALANCE');
        throw new AppError('INSUFFICIENT_BALANCE', 400);
      }
      await transition('redemptions', id, 'created', 'unshield_submitted', {
        unshield_amount: String(toUnshield),
      });
    } else {
      const shielded = await privacy.balanceOf(m.gov);
      if (shielded < amount) {
        // Public LCT can sit at 가맹점 지갑 after an interrupted payout. It cannot
        // be moved inside the pool, so put it back in rather than strand it.
        const { lct } = await import('../chain/client.ts');
        const openLct = (await lct.read.balanceOf([m.gov])) as bigint;
        const need = amount - shielded;
        if (openLct < need) {
          await fail('redemptions', id, 'created', 'INSUFFICIENT_BALANCE');
          throw new AppError('INSUFFICIENT_BALANCE', 400);
        }
        await privacy.shield(m.gov, need, `redemption:${id}:reshield`);
      }
      await transition('redemptions', id, 'created', 'send_submitted');
    }
    r = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [id]);
  }

  if (r?.status === 'send_submitted') {
    try {
      // Only move what is not already there. A redemption resumed after the send
      // landed but before the row advanced would otherwise send a second time,
      // and the first amount is already sitting at 출금 지갑 with nothing pointing
      // at it. PB dedupes by operation key, but the balance is the honest check.
      const atPayout = await privacy.balanceOf(m.personal);
      const need = amount > atPayout ? amount - atPayout : 0n;
      const ref =
        need > 0n
          ? await privacy.send(
              m.gov,
              m.personal,
              need,
              { redemptionId: id },
              `redemption:${id}:transfer`,
            )
          : `reused:${id}`;
      crashPoint('redemption.after_send');
      await exec(`UPDATE redemptions SET send_ref=$2 WHERE id=$1`, [id, ref]);
      await transition('redemptions', id, 'send_submitted', 'sent');
    } catch (e) {
      if (e instanceof ChainPending) return;
      if (e instanceof AppError) {
        await fail('redemptions', id, 'send_submitted', e.code);
      } else if (e instanceof ChainRevert) {
        await fail('redemptions', id, 'send_submitted', mapContractError(e.errorName));
      }
      throw e;
    }
  }

  // 2) Unshield at the target wallet (public transaction, passes the hooks)
  r = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [id]);
  if (r?.status === 'sent') {
    const { lct } = await import('../chain/client.ts');
    const openLct = (await lct.read.balanceOf([target])) as bigint;
    const toUnshield = amount > openLct ? amount - openLct : 0n;
    await transition('redemptions', id, 'sent', 'unshield_submitted', {
      unshield_amount: String(toUnshield),
    });
    r = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [id]);
  }

  if (r?.status === 'unshield_submitted') {
    try {
      const toUnshield = BigInt(r.unshield_amount ?? r.amount);
      if (toUnshield > 0n) {
        // A pool transfer is not spendable the instant send() returns — PB has to
        // index it. Unshielding straight away came back INSUFFICIENT_BALANCE and
        // failed the redemption, stranding the amount at 출금 지갑 where nothing
        // reads it. Leave the row where it is and let the sweep come back: that
        // is what the 5s recovery loop is for.
        if (toPayout && (await privacy.balanceOf(target)) < toUnshield) {
          logger.info(
            { id, target, toUnshield: String(toUnshield) },
            'payout transfer not settled yet, retrying',
          );
          return;
        }
        const ref = await privacy.unshield(target, toUnshield, `redemption:${id}:unshield`);
        crashPoint('redemption.after_unshield');
        await exec(`UPDATE redemptions SET unshield_ref=$2 WHERE id=$1`, [id, ref]);
      }
      await transition('redemptions', id, 'unshield_submitted', 'unshielded');
    } catch (e) {
      if (e instanceof ChainPending) return;
      if (e instanceof AppError) {
        await fail('redemptions', id, 'unshield_submitted', e.code);
      } else if (e instanceof ChainRevert) {
        await fail('redemptions', id, 'unshield_submitted', mapContractError(e.errorName));
      }
      throw e;
    }
  }

  // 3) Burn LCT → pay out the same amount in mKRW, both at the target wallet
  const r2 = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [id]);
  if (r2?.status === 'unshielded') {
    await transition('redemptions', id, 'unshielded', 'redeem_submitted');
  }

  const r3 = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [id]);
  if (r3?.status === 'redeem_submitted') {
    try {
      const tx = await submit({
        operationKey: `redemption:${id}:redeem`,
        relayer: 'relayerA',
        to: config.addr.exchange,
        abi: ChakExchangeAbi,
        functionName: 'redeem',
        args: [target, amount, r3.onchain_ref],
        label: 'redeem',
      });
      crashPoint('redemption.after_redeem');
      await transition('redemptions', id, 'redeem_submitted', 'completed', {
        chain_tx_id: tx.txId,
      });
      await exec(`INSERT INTO latency_samples (kind, ms) VALUES ('redemption',$1)`, [
        Date.now() - started,
      ]);
      await publishBoth(topics.merchant(r3.merchant_id), {
        type: 'redemption.completed',
        redemptionId: id,
        amount: String(amount),
      });
    } catch (e) {
      if (e instanceof ChainPending) return;
      const rev = e instanceof ChainRevert ? e : toChainRevert(e);
      if (isAlreadyProcessed(rev.errorName)) {
        await transition('redemptions', id, 'redeem_submitted', 'completed');
        return;
      }
      await fail('redemptions', id, 'redeem_submitted', mapContractError(rev.errorName));
      throw new AppError(mapContractError(rev.errorName), 400);
    }
  }
}

export function presentRedemption(r: any) {
  return {
    id: r.id,
    amount: r.amount,
    status: r.status,
    failureCode: r.failure_code,
    // 'payout' delivered the won to 출금 지갑; 'settlement' left them at 가맹점 지갑,
    // where they are still the merchant's to spend on a refund. The sales screen
    // must not read the second as money withdrawn.
    destination: r.destination ?? 'settlement',
    createdAt: r.created_at,
  };
}

// ─── Withdrawal (settlement wallet → personal wallet) ───────────────

export async function createWithdrawal(merchantId: string, amount: bigint, requestedId?: string) {
  if (requestedId) {
    const existing = await q1<any>(`SELECT * FROM withdrawals WHERE id=$1`, [requestedId]);
    if (existing) {
      if (existing.merchant_id !== merchantId || BigInt(existing.amount) !== amount) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      await resumeWithdrawal(existing.id);
      return presentWithdrawal(
        (await q1<any>(`SELECT * FROM withdrawals WHERE id=$1`, [existing.id]))!,
      );
    }
  }
  const s = await merchantSummary(merchantId);
  if (BigInt(s.withdrawable) < amount) {
    // Without the hold, the withdrawal ceiling is the whole settlement-wallet KRW
    throw payoutBlocked(BigInt(s.settledMkrw), amount, {
      withdrawable: s.withdrawable,
      softHold: s.softHold,
      requested: String(amount),
    });
  }

  const row = await q1<{ id: string }>(
    `INSERT INTO withdrawals (id, merchant_id, amount, status)
     VALUES (COALESCE($1::uuid,gen_random_uuid()),$2,$3,'created') RETURNING id`,
    [requestedId ?? null, merchantId, String(amount)],
  );
  const id = row!.id;
  await resumeWithdrawal(id);
  const out = await q1<any>(`SELECT * FROM withdrawals WHERE id=$1`, [id]);
  return presentWithdrawal(out!);
}

/**
 * Withdrawal is a plain settlement-wallet → personal-wallet transfer. The settlement
 * wallet is off the allowlist and cannot submit, so a relayer does it via transferFrom.
 *
 * The spender must be the relayer, not the Exchange — an allowance granted to the
 * Exchange only works when the Exchange itself calls. So the settlement wallet grants
 * mKRW allowance in two places:
 *   → Exchange  : cancelAfterRedeem (Exchange transferFroms internally)
 *   → RELAYER_A : withdrawal (relayer transferFroms directly)
 * (spec §4.9 permit #3, #4)
 */
export async function resumeWithdrawal(id: string): Promise<void> {
  const w = await q1<any>(`SELECT * FROM withdrawals WHERE id=$1`, [id]);
  if (!w || ['completed', 'failed'].includes(w.status)) return;
  const m = await loadActor(w.merchant_id);

  if (w.status === 'created') {
    await transition('withdrawals', id, 'created', 'submitted');
  }

  const w2 = await q1<any>(`SELECT * FROM withdrawals WHERE id=$1`, [id]);
  if (w2?.status === 'submitted') {
    try {
      // The relayer submits. Not a permit flow — the settlement wallet already
      // granted an unlimited allowance, so plain transferFrom works.
      const tx = await submit({
        operationKey: `withdrawal:${id}:transfer`,
        relayer: 'relayerA',
        to: config.addr.krw,
        abi: KRWMockAbi,
        functionName: 'transferFrom',
        args: [m.gov, m.personal, BigInt(w2.amount)],
        label: 'withdraw',
      });
      crashPoint('withdrawal.after_transfer');
      await transition('withdrawals', id, 'submitted', 'completed', { chain_tx_id: tx.txId });
      await publishBoth(topics.merchant(w2.merchant_id), {
        type: 'withdrawal.completed',
        withdrawalId: id,
        amount: String(w2.amount),
      });
    } catch (e) {
      if (e instanceof ChainPending) return;
      const rev = e instanceof ChainRevert ? e : toChainRevert(e);
      await fail('withdrawals', id, 'submitted', mapContractError(rev.errorName));
      throw new AppError(mapContractError(rev.errorName), 400);
    }
  }
}

export function presentWithdrawal(w: any) {
  return {
    id: w.id,
    amount: w.amount,
    status: w.status,
    failureCode: w.failure_code,
    createdAt: w.created_at,
  };
}
