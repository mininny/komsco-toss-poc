import { q1, q, exec } from '../db/index.ts';
import { privacy } from '../privacy/index.ts';
import { transition, fail } from '../lib/machine.ts';
import { AppError } from '../lib/errors.ts';
import { publishBoth, publish, topics } from '../realtime/sse.ts';
import { loadActor } from '../lib/auth.ts';
import { verifyQr } from '../qr.ts';
import { logger } from '../lib/logger.ts';
import { lct, merchantRegistry } from '../chain/client.ts';
import { crashPoint } from '../lib/chaos.ts';

/**
 * QR 결제 (spec §6, §10.3)
 *
 *   created → pb_submitted → preconfirmed → completed
 *
 * 토큰 이동이 곧 정산 확정이므로 별도의 정산 절차가 없다.
 * 결제는 풀 내부 은닉 전송이라 외부 관찰자는 결제의 존재 자체를 볼 수 없다.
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

  // 1. 검증: HMAC / 만료 / nonce 미사용
  const qr = await verifyQr(qrPayload, userAmount);
  const merchant = await loadActor(qr.merchantId);
  const amount = qr.amount!;

  // 가맹점 활성 / 사용자 동결 여부 — 온체인 상태를 신뢰 원천으로 삼는다
  const [active, userFrozen, merchantFrozen] = await Promise.all([
    merchantRegistry.read.isActive([merchant.gov]) as Promise<boolean>,
    lct.read.frozen([user.gov]) as Promise<boolean>,
    lct.read.frozen([merchant.gov]) as Promise<boolean>,
  ]);
  if (!active) throw new AppError('MERCHANT_INACTIVE', 400);
  if (userFrozen || merchantFrozen) throw new AppError('ACCOUNT_FROZEN', 400);

  const balance = await privacy.balanceOf(user.gov);
  if (balance < amount) throw new AppError('INSUFFICIENT_BALANCE', 400, {
    balance: String(balance),
    required: String(amount),
  });

  // 2. payments 행 생성. qr_nonce UNIQUE 제약이 DB 레벨에서 이중 스캔을 차단한다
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

  // 3~4. 동일한 재개 함수를 정상 경로와 recovery sweep이 공유한다. 응답은
  // preconfirmed까지만 기다리고, completed는 백그라운드에서 이어 간다.
  await resumePayment(id, 'preconfirmed');
  void resumePayment(id).catch((e) => logger.error({ err: e, id }, 'payment completion failed'));

  const out = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  return { ...present(out!), merchantName: merchant.displayName };
}

function waitFor(ref: string, target: 'preconfirmed' | 'completed'): Promise<void> {
  return new Promise((resolve, reject) => {
    const h = privacy.watch(ref, (status) => {
      if (status === target || (target === 'preconfirmed' && status === 'completed')) {
        h.unsubscribe();
        resolve();
      } else if (status === 'failed') {
        h.unsubscribe();
        reject(new Error('privacy transfer failed'));
      }
    });
  });
}

/** 복구 스윕용 */
export async function resumePayment(
  id: string,
  stopAfter?: 'preconfirmed',
): Promise<void> {
  let p = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  if (!p || ['completed', 'failed'].includes(p.status)) return;
  const [user, merchant] = await Promise.all([loadActor(p.user_id), loadActor(p.merchant_id)]);
  const startedAt = new Date(p.created_at).getTime();

  if (p.status === 'created') {
    await transition('payments', id, 'created', 'pb_submitted');
    p = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  }

  if (p?.status === 'pb_submitted') {
    // send와 ledger write는 operation id 기준 멱등이다. pb_ref 저장 직전 크래시도
    // 같은 ref를 되찾아 오므로 잔액을 두 번 차감하지 않는다.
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
    // 결제매체 (chak 매뉴얼의 '가맹점 APP QR' / '가맹점 STAND QR').
    // 금액이 박힌 동적 QR만 nonce를 갖는다 — 금액 없는 스탠드 QR은 서명만 있고
    // 행이 없다(qr.ts). 따로 칸을 두지 않아도 이 하나로 매체가 갈린다.
    qrKind: p.qr_nonce ? 'app' : 'stand',
    preconfirmedAt: p.preconfirmed_at,
    completedAt: p.completed_at,
    createdAt: p.created_at,
  };
}
