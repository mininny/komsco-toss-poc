import { keccak256, toHex } from 'viem';
import { ChakExchangeAbi, type CancelBranch } from '@chak/shared';
import { q1, q, exec, tx } from '../db/index.ts';
import { config } from '../config.ts';
import { submit, toChainRevert, ChainPending, ChainRevert } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import { transition, transitionWithClient, fail } from '../lib/machine.ts';
import { AppError, mapContractError, isAlreadyProcessed } from '../lib/errors.ts';
import { publishBoth, publish, topics } from '../realtime/sse.ts';
import { loadActor, type ActorWallets } from '../lib/auth.ts';
import { krw, lct } from '../chain/client.ts';
import { logger } from '../lib/logger.ts';
import { crashPoint } from '../lib/chaos.ts';

/**
 * Cancel (spec §5)
 *
 *   pending_approval → approved → executing → post_shield → completed
 *          ├→ rejected                 └→ (revert) one re-branch → executing | failed
 *          └→ expired
 *
 * There is one kind of cancel request. The user cancels, the merchant app receives
 * an approval request, and nothing proceeds until the merchant approves; only the
 * execution path varies with where the funds sit. Funding comes from the merchant's
 * own assets, not operator collateral — if short it fails and the two parties settle
 * it directly (civil matter).
 */

/**
 * Cancels not yet resolved — the states that reserve an amount.
 *
 * The payment's remaining cancellable amount (requestCancel) and the merchant's soft
 * hold (settlement.pendingCancelTotal) must read the same list. With awaiting_funds
 * missing from one of them, approved-but-unfunded amounts vanished from the
 * cancellable total: the same payment could be refunded in full twice, and the second
 * refund only tripped the finalization invariant after the on-chain move — leaving
 * the merchant out of pocket.
 */
export const OPEN_CANCEL_STATUSES = [
  'pending_approval',
  'approved',
  'awaiting_funds',
  'executing',
  'post_shield',
] as const;

// ─── 1) Create the request ──────────────────────────────────────────

export async function requestCancel(
  userId: string,
  paymentId: string,
  amount: bigint,
  reason?: string,
  requestedId?: string,
) {
  if (requestedId) {
    const existing = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [requestedId]);
    if (existing) {
      if (
        existing.user_id !== userId ||
        existing.payment_id !== paymentId ||
        BigInt(existing.amount) !== amount
      ) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      return present(existing);
    }
  }
  // Compute the available amount and insert the request while the payment row is
  // locked, so concurrent partial cancels under different idempotency keys
  // serialize through this critical section.
  const created = await tx(async (c) => {
    const payment = await c.query<any>(`SELECT * FROM payments WHERE id=$1 FOR UPDATE`, [
      paymentId,
    ]);
    const p = payment.rows[0];
    if (!p) throw new AppError('NOT_FOUND', 404);
    if (p.user_id !== userId) throw new AppError('FORBIDDEN', 403);
    if (!['preconfirmed', 'completed'].includes(p.status)) {
      throw new AppError('PAYMENT_NOT_CANCELLABLE', 409);
    }

    const inflight = await c.query<{ sum: string }>(
      `SELECT COALESCE(SUM(amount),0)::text AS sum FROM cancel_requests
       WHERE payment_id=$1 AND status = ANY($2)`,
      [paymentId, [...OPEN_CANCEL_STATUSES]],
    );
    const available =
      BigInt(p.amount) - BigInt(p.cancelled_amount) - BigInt(inflight.rows[0]?.sum ?? '0');
    if (amount > available) {
      throw new AppError('CANCEL_AMOUNT_EXCEEDS', 400, {
        requested: String(amount),
        available: String(available),
      });
    }

    const id = requestedId ?? crypto.randomUUID();
    const onchainRef = keccak256(toHex(id));
    await c.query(
      `INSERT INTO cancel_requests
         (id, payment_id, user_id, merchant_id, amount, status, reason, onchain_ref, expires_at)
       VALUES ($1,$2,$3,$4,$5,'pending_approval',$6,$7,
               now() + ($8 || ' seconds')::interval)`,
      [
        id,
        paymentId,
        userId,
        p.merchant_id,
        String(amount),
        reason ?? null,
        onchainRef,
        String(config.app.cancelTimeoutSec),
      ],
    );
    return { id, payment: p };
  });
  const { id } = created;
  const p = created.payment;

  const user = await loadActor(userId);
  await publishBoth(topics.merchant(p.merchant_id), {
    type: 'cancel.requested',
    cancelId: id,
    paymentId,
    amount: String(amount),
    userName: user.displayName,
  });

  const out = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [id]);
  return present(out!);
}

// ─── 2) Merchant approval / rejection ───────────────────────────────

export async function decideCancel(merchantId: string, cancelId: string, approve: boolean) {
  const decision = await tx(async (db) => {
    const selected = await db.query<any>(`SELECT * FROM cancel_requests WHERE id=$1 FOR UPDATE`, [
      cancelId,
    ]);
    const c = selected.rows[0];
    if (!c) throw new AppError('NOT_FOUND', 404);
    if (c.merchant_id !== merchantId) throw new AppError('FORBIDDEN', 403);
    if (c.status !== 'pending_approval') return { status: c.status, changed: false };

    // The expiry sweeper and an approval race under the same row lock. An approval
    // arriving after expires_at must not start moving funds just because it ran first.
    if (new Date(c.expires_at).getTime() <= Date.now()) {
      await transitionWithClient(db, 'cancel_requests', cancelId, 'pending_approval', 'expired', {
        failure_code: 'MERCHANT_NO_RESPONSE',
      });
      return { status: 'expired', changed: true };
    }

    const status = approve ? 'approved' : 'rejected';
    await transitionWithClient(db, 'cancel_requests', cancelId, 'pending_approval', status, {
      decided_by: merchantId,
      ...(approve ? { approved_at: new Date() } : { failure_code: 'MERCHANT_REJECTED' }),
    });
    return { status, changed: true };
  });

  if (decision.status === 'rejected' || decision.status === 'expired') {
    if (decision.changed) await notifyResolved(cancelId);
    const out = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
    return present(out!);
  }

  if (decision.status !== 'approved') {
    const out = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
    return present(out!);
  }

  await executeCancel(cancelId).catch((e) =>
    logger.error({ err: e, cancelId }, 'cancel execution failed'),
  );
  const out = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  return present(out!);
}

// ─── 3) Locate the funds (spec §5.3) ────────────────────────────────

export async function resolveBranch(
  merchant: ActorWallets,
  amount: bigint,
): Promise<{ branch: CancelBranch; poolLct: bigint; openLct: bigint; mkrw: bigint }> {
  const [poolLct, openLct, mkrw] = await Promise.all([
    privacy.balanceOf(merchant.gov),
    lct.read.balanceOf([merchant.gov]) as Promise<bigint>,
    krw.read.balanceOf([merchant.gov]) as Promise<bigint>,
  ]);

  // PoC simplification: pick the first location that covers the full amount on its
  // own. Splitting across locations adds complexity with no demo value.
  let branch: CancelBranch;
  if (poolLct >= amount) branch = 'S1';
  else if (openLct >= amount) branch = 'S2';
  else if (mkrw >= amount) branch = 'S3';
  else branch = 'S4';

  return { branch, poolLct, openLct, mkrw };
}

// ─── 4) Execution (spec §5.2, §5.4) ─────────────────────────────────

export async function executeCancel(cancelId: string): Promise<void> {
  let c = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  if (!c || ['completed', 'rejected', 'expired', 'failed'].includes(c.status)) return;

  const merchant = await loadActor(c.merchant_id);
  const user = await loadActor(c.user_id);
  const amount = BigInt(c.amount);

  // Branch selection happens at execution time, not request time (D6).
  //
  // S4 (merchant has no funds right now) used to end in permanent failure, but it
  // means "not yet", not "never" — one incoming payment is enough. So it parks in
  // awaiting_funds and the recovery sweep re-resolves the branch every 5s, running
  // the moment funds appear. Meanwhile the amount stays inside pendingCancelTotal's
  // hold, so the merchant cannot withdraw it first.
  if (c.status === 'approved' || c.status === 'awaiting_funds') {
    const { branch } = await resolveBranch(merchant, amount);
    if (branch === 'S4') {
      if (c.status === 'approved') {
        await transition('cancel_requests', cancelId, 'approved', 'awaiting_funds', { branch });
      }
      return;
    }
    await transition('cancel_requests', cancelId, ['approved', 'awaiting_funds'], 'executing', {
      branch,
    });
    c = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  }

  if (c?.status === 'executing') {
    const branch = c.branch as CancelBranch;
    if (branch === 'S4') {
      // Funds gone again after re-branching — park in awaiting_funds instead of ending
      await transition('cancel_requests', cancelId, 'executing', 'awaiting_funds');
      return;
    }

    try {
      await runBranch(branch, user, merchant, amount, c.onchain_ref, cancelId);
      crashPoint('cancel.after_branch');
    } catch (e) {
      if (e instanceof ChainPending) return;
      const rev = e instanceof ChainRevert ? e : toChainRevert(e);
      if (!isAlreadyProcessed(rev.errorName)) {
        if (Number(c.retry_count) < 1 && isFundsError(e, rev)) {
          // Re-branch once, and only for balance races. Policy, freeze and infra
          // errors are never routed around via a different funding path.
          logger.warn({ cancelId, branch, err: rev.errorName }, 'cancel re-branching');
          const moved = await transition('cancel_requests', cancelId, 'executing', 'approved', {
            retry_count: Number(c.retry_count) + 1,
          });
          if (moved) return executeCancel(cancelId);
          return;
        }
        const code = e instanceof AppError ? e.code : mapContractError(rev.errorName);
        if (await fail('cancel_requests', cancelId, 'executing', code)) {
          await notifyResolved(cancelId);
        }
        return;
      }
    }

    await transition('cancel_requests', cancelId, 'executing', 'post_shield');
  }

  // Re-shield the LCT that went back to the user. S1 is a pool-internal transfer,
  // already shielded, so it skips this.
  const c2 = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  if (c2?.status === 'post_shield') {
    if (c2.branch !== 'S1') {
      try {
        const ref = await privacy.shield(user.gov, amount, `cancel:${cancelId}:shield`);
        crashPoint('cancel.after_shield');
        await exec(`UPDATE cancel_requests SET pb_ref=$2 WHERE id=$1`, [cancelId, ref]);
      } catch (e) {
        if (e instanceof ChainPending) return;
        // The refund already moved to the user's public balance. Marking failed here
        // would release the reservation and allow a second refund of the same amount,
        // so stay in post_shield.
        throw e;
      }
    }
    // Both DB writes after the external asset move must commit together. The amount
    // was reserved under the payment lock at request time, so a constraint violation
    // here signals data corruption.
    const finalized = await tx(async (db) => {
      const moved = await transitionWithClient(
        db,
        'cancel_requests',
        cancelId,
        'post_shield',
        'completed',
      );
      if (!moved) return false;
      const updated = await db.query(
        `UPDATE payments
         SET cancelled_amount = cancelled_amount + $2, updated_at=now()
         WHERE id=$1 AND cancelled_amount + $2 <= amount`,
        [c2.payment_id, String(amount)],
      );
      if (updated.rowCount !== 1) {
        throw new Error(`cancel finalization invariant failed: ${cancelId}`);
      }
      return true;
    });
    if (finalized) await notifyResolved(cancelId);
  }
}

async function runBranch(
  branch: CancelBranch,
  user: ActorWallets,
  merchant: ActorWallets,
  amount: bigint,
  ref: string,
  cancelId: string,
): Promise<void> {
  switch (branch) {
    /**
     * S1 — LCT still in the merchant's pool account. An exact reverse of the payment.
     * No on-chain transaction, so neither the cancel nor its amount is exposed and gas
     * is minimal. In the normal flow this path dominates.
     */
    case 'S1':
      await privacy.send(
        merchant.gov,
        user.gov,
        amount,
        { cancelRef: ref },
        `cancel:${cancelId}:send`,
      );
      return;

    /** S2 — merchant unshielded but has not redeemed. Moves LCT back only, no real funds. */
    case 'S2':
      await submit({
        operationKey: `cancel:${cancelId}:before-redeem`,
        relayer: 'relayerB',
        to: config.addr.exchange,
        abi: ChakExchangeAbi,
        functionName: 'cancelBeforeRedeem',
        args: [user.gov, merchant.gov, amount, ref],
        label: 'cancelBeforeRedeem',
      });
      return;

    /** S3 — already redeemed to mKRW. Debit the merchant's mKRW and re-mint the same LCT. */
    case 'S3':
      await submit({
        operationKey: `cancel:${cancelId}:after-redeem`,
        relayer: 'relayerB',
        to: config.addr.exchange,
        abi: ChakExchangeAbi,
        functionName: 'cancelAfterRedeem',
        args: [user.gov, merchant.gov, amount, ref],
        label: 'cancelAfterRedeem',
      });
      return;

    case 'S4':
      throw new AppError('FUNDS_UNAVAILABLE', 400);
  }
}

function isFundsError(error: unknown, revert: ChainRevert): boolean {
  if (error instanceof AppError) return error.code === 'FUNDS_UNAVAILABLE';
  if (String((error as Error)?.message ?? '').includes('insufficient shielded balance'))
    return true;
  return ['InsufficientMerchantFunds', 'ERC20InsufficientBalance'].includes(revert.errorName ?? '');
}

async function notifyResolved(cancelId: string): Promise<void> {
  const c = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  if (!c) return;
  const ev = {
    type: 'cancel.resolved' as const,
    cancelId,
    status: c.status,
    branch: c.branch,
    failureCode: c.failure_code,
  };
  await publish(topics.user(c.user_id), ev);
  await publishBoth(topics.merchant(c.merchant_id), ev);
}

// ─── 5) Timeout sweep ───────────────────────────────────────────────

/** Auto-expires requests the merchant did not answer in time. */
export async function expireStaleCancels(): Promise<number> {
  const rows = await q<{ id: string }>(
    `SELECT id FROM cancel_requests
     WHERE status='pending_approval' AND expires_at < now() LIMIT 50`,
  );
  for (const r of rows) {
    if (
      await transition('cancel_requests', r.id, 'pending_approval', 'expired', {
        failure_code: 'MERCHANT_NO_RESPONSE',
      })
    ) {
      await notifyResolved(r.id);
    }
  }
  return rows.length;
}

export async function resumeCancel(id: string): Promise<void> {
  await executeCancel(id);
}

export async function listPendingApprovals(merchantId: string) {
  const rows = await q<any>(
    `SELECT c.*, u.display_name AS user_name, p.amount AS payment_amount, p.created_at AS paid_at
     FROM cancel_requests c
     JOIN actors u ON u.id = c.user_id
     JOIN payments p ON p.id = c.payment_id
     WHERE c.merchant_id=$1 AND c.status='pending_approval'
     ORDER BY c.requested_at ASC`,
    [merchantId],
  );
  return rows.map(present);
}

export async function listForUser(userId: string) {
  const rows = await q<any>(
    `SELECT c.*, m.display_name AS merchant_name
     FROM cancel_requests c JOIN actors m ON m.id = c.merchant_id
     WHERE c.user_id=$1 ORDER BY c.requested_at DESC LIMIT 50`,
    [userId],
  );
  return rows.map(present);
}

export function present(c: any) {
  return {
    id: c.id,
    paymentId: c.payment_id,
    amount: c.amount,
    status: c.status,
    branch: c.branch,
    reason: c.reason,
    failureCode: c.failure_code,
    userName: c.user_name,
    merchantName: c.merchant_name,
    paymentAmount: c.payment_amount,
    requestedAt: c.requested_at,
    expiresAt: c.expires_at,
  };
}
