import { q1, q, exec } from '../db/index.ts';
import { privacy } from '../privacy/index.ts';
import { transition, fail } from '../lib/machine.ts';
import { AppError } from '../lib/errors.ts';
import { publishBoth, publish, topics } from '../realtime/sse.ts';
import { loadActor } from '../lib/auth.ts';
import { verifyQr } from '../qr.ts';
import { logger } from '../lib/logger.ts';
import { lct, merchantRegistry } from '../chain/client.ts';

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
) {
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
      `INSERT INTO payments (user_id, merchant_id, amount, status, qr_nonce)
       VALUES ($1,$2,$3,'created',$4) RETURNING id`,
      [userId, merchant.id, String(amount), qr.nonce],
    );
    id = row!.id;
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError('QR_ALREADY_USED', 409); // unique violation
    throw e;
  }
  if (qr.nonce) await exec(`UPDATE qr_codes SET used_at=now() WHERE nonce=$1`, [qr.nonce]);

  const startedAt = Date.now();

  // 3. 풀 은닉 전송 제출
  await transition('payments', id, 'created', 'pb_submitted');
  let pbRef: string;
  try {
    pbRef = await privacy.send(user.gov, merchant.gov, amount, { paymentId: id });
  } catch (e) {
    await fail('payments', id, 'pb_submitted', 'INTERNAL');
    throw e;
  }
  await exec(`UPDATE payments SET pb_ref=$2 WHERE id=$1`, [id, pbRef]);

  // 4. preconfirmed (< 1초) → 사용자 응답 + 가맹점 SSE 알림
  await waitFor(pbRef, 'preconfirmed');
  await transition('payments', id, 'pb_submitted', 'preconfirmed', {
    preconfirmed_at: new Date(),
  });
  await exec(`INSERT INTO latency_samples (kind, ms) VALUES ('payment_preconfirm',$1)`, [
    Date.now() - startedAt,
  ]);

  await publishBoth(topics.merchant(merchant.id), {
    type: 'payment.preconfirmed',
    paymentId: id,
    amount: String(amount),
    merchantName: merchant.displayName,
    userName: user.displayName,
  });
  await publish(topics.user(userId), {
    type: 'payment.preconfirmed',
    paymentId: id,
    amount: String(amount),
    merchantName: merchant.displayName,
    userName: user.displayName,
  });

  // 5. completed (3~4초) → 확정. 사용자를 기다리게 하지 않는다.
  void (async () => {
    try {
      await waitFor(pbRef, 'completed');
      await transition('payments', id, 'preconfirmed', 'completed', { completed_at: new Date() });
      await exec(`INSERT INTO latency_samples (kind, ms) VALUES ('payment_complete',$1)`, [
        Date.now() - startedAt,
      ]);
      await publishBoth(topics.merchant(merchant.id), { type: 'payment.completed', paymentId: id });
      await publish(topics.user(userId), { type: 'payment.completed', paymentId: id });
    } catch (e) {
      logger.error({ err: e, id }, 'payment completion failed');
    }
  })();

  const out = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  return { ...present(out!), merchantName: merchant.displayName };
}

function waitFor(ref: string, target: 'preconfirmed' | 'completed'): Promise<void> {
  return new Promise((resolve, reject) => {
    const h = privacy.watch(ref, (status) => {
      if (status === target) {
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
export async function resumePayment(id: string): Promise<void> {
  const p = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [id]);
  if (!p) return;
  // pb_submitted 이상이면 전송은 이미 기장되었다. 상태만 전진시킨다.
  if (p.status === 'pb_submitted' && p.pb_ref) {
    await transition('payments', id, 'pb_submitted', 'preconfirmed', {
      preconfirmed_at: new Date(),
    });
  }
  if (p.status === 'preconfirmed' || p.status === 'pb_submitted') {
    await transition('payments', id, ['preconfirmed', 'pb_submitted'], 'completed', {
      completed_at: new Date(),
    });
  }
  if (p.status === 'created') {
    await fail('payments', id, 'created', 'INTERNAL');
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
    preconfirmedAt: p.preconfirmed_at,
    completedAt: p.completed_at,
    createdAt: p.created_at,
  };
}
