import { q1, q, exec } from '../db/index.ts';
import { privacy, PbPending } from '../privacy/index.ts';
import { config } from '../config.ts';
import { transition, fail } from '../lib/machine.ts';
import { AppError } from '../lib/errors.ts';
import { publishBoth, publish, topics } from '../realtime/sse.ts';
import { loadActor } from '../lib/auth.ts';
import { verifyQr } from '../qr.ts';
import { logger } from '../lib/logger.ts';
import { lct, merchantRegistry } from '../chain/client.ts';
import { crashPoint } from '../lib/chaos.ts';

/**
 * QR payment (spec §6, §10.3)
 *
 *   created → pb_submitted → preconfirmed → completed
 *
 * The token move is the settlement, so there is no separate settlement step.
 * Payment is a shielded transfer inside the pool — outside observers cannot see
 * that a payment happened at all.
 */
export async function createPayment(
  userId: string,
  qrPayload: string,
  userAmount: bigint | undefined,
  requestedId?: string,
) {
  if (requestedId) {
    const existing = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [requestedId]);
    if (existing) {
      if (existing.user_id !== userId) throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      await resumePayment(existing.id, 'preconfirmed');
      const out = await q1<any>(
        `SELECT p.*, m.display_name AS merchant_name FROM payments p
         JOIN actors m ON m.id=p.merchant_id WHERE p.id=$1`,
        [existing.id],
      );
      return { ...present(out!), merchantName: out!.merchant_name };
    }
  }
  const user = await loadActor(userId);

  // 1. Verify: HMAC / expiry / nonce unused
  const qr = await verifyQr(qrPayload, userAmount);
  const merchant = await loadActor(qr.merchantId);
  const amount = qr.amount!;

  // Merchant active / account frozen — on-chain state is the source of truth
  const [active, userFrozen, merchantFrozen] = await Promise.all([
    merchantRegistry.read.isActive([merchant.gov]) as Promise<boolean>,
    lct.read.frozen([user.gov]) as Promise<boolean>,
    lct.read.frozen([merchant.gov]) as Promise<boolean>,
  ]);
  if (!active) throw new AppError('MERCHANT_INACTIVE', 400);
  if (userFrozen || merchantFrozen) throw new AppError('ACCOUNT_FROZEN', 400);

  const balance = await privacy.balanceOf(user.gov);
  if (balance < amount)
    throw new AppError('INSUFFICIENT_BALANCE', 400, {
      balance: String(balance),
      required: String(amount),
    });

  // 2. Create the payments row. The qr_nonce UNIQUE constraint blocks double scans at the DB level
  let id: string;
  try {
    const row = await q1<{ id: string }>(
      `INSERT INTO payments (id, user_id, merchant_id, amount, status, qr_nonce)
       VALUES (COALESCE($1::uuid,gen_random_uuid()),$2,$3,$4,'created',$5) RETURNING id`,
      [requestedId ?? null, userId, merchant.id, String(amount), qr.nonce],
    );
    id = row!.id;
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError('QR_ALREADY_USED', 409); // unique violation
    throw e;
  }
  if (qr.nonce) await exec(`UPDATE qr_codes SET used_at=now() WHERE nonce=$1`, [qr.nonce]);

  // 3-4. The normal path and the recovery sweep share one resume function. The
  // response waits only for preconfirmed; completed continues in the background.
  await resumePayment(id, 'preconfirmed');
  void resumePayment(id).catch((e) => logger.error({ err: e, id }, 'payment completion failed'));

  const out = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  return { ...present(out!), merchantName: merchant.displayName };
}

/**
 * Wait for a status — always with a deadline.
 *
 * The watch callback fires only on *change*, so a PB operation stuck in pending
 * never fires again and this promise, previously un-timed, never settled. Meanwhile
 * the recovery sweep held the payment as "resuming", so the very mechanism meant to
 * rescue it was blocked by it.
 *
 * Timing out is not a failure: the operation is persisted and converges under the
 * same operation id. Throw PbPending to answer "still confirming" and let the next
 * sweep pick up at the same point.
 */
function waitFor(
  ref: string,
  target: 'preconfirmed' | 'completed',
  timeoutMs = config.privacyBoost.watchTimeoutMs,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      h.unsubscribe();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new PbPending(ref))), timeoutMs);
    timer.unref?.();
    const h = privacy.watch(ref, (status) => {
      if (status === target || (target === 'preconfirmed' && status === 'completed')) {
        finish(resolve);
      } else if (status === 'failed') {
        // PB settled it as failed, so close the payment as failed too (AppError leads to fail)
        finish(() => reject(new AppError('INTERNAL', 500)));
      }
    });
  });
}

/** For the recovery sweep. */
export async function resumePayment(id: string, stopAfter?: 'preconfirmed'): Promise<void> {
  let p = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  if (!p || ['completed', 'failed'].includes(p.status)) return;
  const [user, merchant] = await Promise.all([loadActor(p.user_id), loadActor(p.merchant_id)]);
  const startedAt = new Date(p.created_at).getTime();

  if (p.status === 'created') {
    await transition('payments', id, 'created', 'pb_submitted');
    p = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  }

  if (p?.status === 'pb_submitted') {
    // send and the ledger write are idempotent per operation id. A crash just before
    // pb_ref is stored recovers the same ref, so the balance is never debited twice.
    let pbRef: string;
    try {
      pbRef = await privacy.send(
        user.gov,
        merchant.gov,
        BigInt(p.amount),
        { paymentId: id },
        `payment:${id}:send`,
      );
      crashPoint('payment.after_send');
      await exec(`UPDATE payments SET pb_ref=COALESCE(pb_ref,$2), updated_at=now() WHERE id=$1`, [
        id,
        pbRef,
      ]);
      await waitFor(pbRef, 'preconfirmed');
    } catch (e) {
      if (e instanceof AppError) await fail('payments', id, 'pb_submitted', e.code);
      throw e;
    }
    const moved = await transition('payments', id, 'pb_submitted', 'preconfirmed', {
      preconfirmed_at: new Date(),
    });
    if (moved) {
      await exec(`INSERT INTO latency_samples (kind, ms) VALUES ('payment_preconfirm',$1)`, [
        Date.now() - startedAt,
      ]);
      const event = {
        type: 'payment.preconfirmed' as const,
        paymentId: id,
        amount: String(p.amount),
        merchantName: merchant.displayName,
        userName: user.displayName,
      };
      await publishBoth(topics.merchant(merchant.id), event);
      await publish(topics.user(user.id), event);
    }
  }

  if (stopAfter === 'preconfirmed') return;

  p = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  if (p?.status === 'preconfirmed') {
    if (!p.pb_ref) throw new Error(`payment ${id} has no privacy reference`);
    await waitFor(p.pb_ref, 'completed');
    const moved = await transition('payments', id, 'preconfirmed', 'completed', {
      completed_at: new Date(),
    });
    if (moved) {
      await exec(`INSERT INTO latency_samples (kind, ms) VALUES ('payment_complete',$1)`, [
        Date.now() - startedAt,
      ]);
      await publishBoth(topics.merchant(merchant.id), { type: 'payment.completed', paymentId: id });
      await publish(topics.user(user.id), { type: 'payment.completed', paymentId: id });
    }
  }
}

export async function listHistory(actorId: string, role: 'user' | 'merchant') {
  const col = role === 'user' ? 'user_id' : 'merchant_id';
  return q<any>(
    `SELECT p.*, u.display_name AS user_name, m.display_name AS merchant_name,
            COALESCE((SELECT SUM(amount) FROM cancel_requests cr
                      WHERE cr.payment_id = p.id AND cr.status IN
                      ('pending_approval','approved','executing','post_shield')),0) AS pending_cancel
     FROM payments p
     JOIN actors u ON u.id = p.user_id
     JOIN actors m ON m.id = p.merchant_id
     WHERE p.${col} = $1 ORDER BY p.created_at DESC LIMIT 100`,
    [actorId],
  );
}

export function present(p: any) {
  return {
    id: p.id,
    amount: p.amount,
    cancelledAmount: p.cancelled_amount,
    status: p.status,
    merchantName: p.merchant_name,
    userName: p.user_name,
    pendingCancel: p.pending_cancel ?? '0',
    // Payment medium ('가맹점 APP QR' / '가맹점 STAND QR' in the chak manual).
    // Only dynamic QRs with a baked-in amount carry a nonce; amount-less stand QRs
    // are signature-only with no row (qr.ts), so this alone separates the two.
    qrKind: p.qr_nonce ? 'app' : 'stand',
    preconfirmedAt: p.preconfirmed_at,
    completedAt: p.completed_at,
    createdAt: p.created_at,
  };
}
