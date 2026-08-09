import { keccak256, toHex } from 'viem';
import { ChakExchangeAbi, type CancelBranch } from '@chak/shared';
import { q1, q, exec } from '../db/index.ts';
import { config } from '../config.ts';
import { submit, toChainRevert, ChainRevert } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import { transition, fail } from '../lib/machine.ts';
import { AppError, mapContractError, isAlreadyProcessed } from '../lib/errors.ts';
import { publishBoth, publish, topics } from '../realtime/sse.ts';
import { loadActor, type ActorWallets } from '../lib/auth.ts';
import { krw, lct } from '../chain/client.ts';
import { logger } from '../lib/logger.ts';

/**
 * 취소 (spec §5)
 *
 *   pending_approval → approved → executing → post_shield → completed
 *          ├→ rejected                 └→ (revert) 재분기 1회 → executing | failed
 *          └→ expired
 *
 * '취소'는 하나의 요청 종류다. 사용자가 결제를 취소하면 가맹점 앱에 승인 요청이
 * 전송되고, 가맹점이 승인해야만 처리가 진행된다. 처리 방식만 자금 소재에 따라 갈린다.
 * 재원은 운영자 담보금이 아니라 가맹점 자신이 보유한 자산이며, 부족하면 실패하고
 * 사용자·가맹점이 직접 협의(민사)한다.
 */

// ─── 1) 요청 생성 ───────────────────────────────────────────────────

export async function requestCancel(
  userId: string,
  paymentId: string,
  amount: bigint,
  reason?: string,
) {
  const p = await q1<any>(`SELECT * FROM payments WHERE id=$1`, [paymentId]);
  if (!p) throw new AppError('NOT_FOUND', 404);
  if (p.user_id !== userId) throw new AppError('FORBIDDEN', 403);

  // 결제 존재·금액·중복 취소 여부 검증 (spec §5.5)
  const inflight = await q1<{ sum: string }>(
    `SELECT COALESCE(SUM(amount),0)::text AS sum FROM cancel_requests
     WHERE payment_id=$1 AND status IN ('pending_approval','approved','executing','post_shield')`,
    [paymentId],
  );
  const available = BigInt(p.amount) - BigInt(p.cancelled_amount) - BigInt(inflight?.sum ?? '0');
  if (amount > available) {
    throw new AppError('CANCEL_AMOUNT_EXCEEDS', 400, {
      requested: String(amount),
      available: String(available),
    });
  }

  const row = await q1<{ id: string }>(
    `INSERT INTO cancel_requests
       (payment_id, user_id, merchant_id, amount, status, reason, onchain_ref, expires_at)
     VALUES ($1,$2,$3,$4,'pending_approval',$5,'pending', now() + ($6 || ' seconds')::interval)
     RETURNING id`,
    [paymentId, userId, p.merchant_id, String(amount), reason ?? null,
     String(config.app.cancelTimeoutSec)],
  );
  const id = row!.id;
  await exec(`UPDATE cancel_requests SET onchain_ref=$2 WHERE id=$1`, [id, keccak256(toHex(id))]);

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

// ─── 2) 가맹점 승인 / 거절 ──────────────────────────────────────────

export async function decideCancel(merchantId: string, cancelId: string, approve: boolean) {
  const c = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  if (!c) throw new AppError('NOT_FOUND', 404);
  if (c.merchant_id !== merchantId) throw new AppError('FORBIDDEN', 403);

  if (!approve) {
    await transition('cancel_requests', cancelId, 'pending_approval', 'rejected', {
      decided_by: merchantId,
      failure_code: 'MERCHANT_REJECTED',
    });
    await notifyResolved(cancelId);
    const out = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
    return present(out!);
  }

  if (
    !(await transition('cancel_requests', cancelId, 'pending_approval', 'approved', {
      approved_at: new Date(),
      decided_by: merchantId,
    }))
  ) {
    const out = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
    return present(out!);
  }

  await executeCancel(cancelId).catch((e) =>
    logger.error({ err: e, cancelId }, 'cancel execution failed'),
  );
  const out = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  return present(out!);
}

// ─── 3) 자금 소재 판정 (spec §5.3) ──────────────────────────────────

export async function resolveBranch(
  merchant: ActorWallets,
  amount: bigint,
): Promise<{ branch: CancelBranch; poolLct: bigint; openLct: bigint; mkrw: bigint }> {
  const [poolLct, openLct, mkrw] = await Promise.all([
    privacy.balanceOf(merchant.gov),
    lct.read.balanceOf([merchant.gov]) as Promise<bigint>,
    krw.read.balanceOf([merchant.gov]) as Promise<bigint>,
  ]);

  // PoC 단순화: 단일 상태에서 전액 충당 가능한 첫 상태를 고른다.
  // 분할 충당은 구현 복잡도만 늘리고 시연 가치가 없다.
  let branch: CancelBranch;
  if (poolLct >= amount) branch = 'S1';
  else if (openLct >= amount) branch = 'S2';
  else if (mkrw >= amount) branch = 'S3';
  else branch = 'S4';

  return { branch, poolLct, openLct, mkrw };
}

// ─── 4) 실행 (spec §5.2, §5.4) ──────────────────────────────────────

export async function executeCancel(cancelId: string): Promise<void> {
  const c = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  if (!c || ['completed', 'rejected', 'expired', 'failed'].includes(c.status)) return;

  const merchant = await loadActor(c.merchant_id);
  const user = await loadActor(c.user_id);
  const amount = BigInt(c.amount);

  if (c.status === 'approved') {
    // 분기 판정은 요청 시점이 아니라 실행 시점에 한다 (D6).
    const { branch } = await resolveBranch(merchant, amount);
    if (!(await transition('cancel_requests', cancelId, 'approved', 'executing', { branch })))
      return;

    if (branch === 'S4') {
      await fail('cancel_requests', cancelId, 'executing', 'FUNDS_UNAVAILABLE');
      await notifyResolved(cancelId);
      return;
    }

    try {
      await runBranch(branch, user, merchant, amount, c.onchain_ref);
    } catch (e) {
      const rev = e instanceof ChainRevert ? e : toChainRevert(e);
      if (isAlreadyProcessed(rev.errorName)) {
        // 이미 온체인에 반영됨
      } else if (c.retry_count < 1) {
        // 잔액 부족으로 실패 → 한 단계 아래 상태로 1회 자동 재분기 (D6)
        logger.warn({ cancelId, branch, err: rev.errorName }, 'cancel re-branching');
        await exec(
          `UPDATE cancel_requests SET retry_count=retry_count+1, status='approved' WHERE id=$1`,
          [cancelId],
        );
        return executeCancel(cancelId);
      } else {
        await fail('cancel_requests', cancelId, 'executing', mapContractError(rev.errorName));
        await notifyResolved(cancelId);
        return;
      }
    }

    await transition('cancel_requests', cancelId, 'executing', 'post_shield');
  }

  // 사용자에게 돌아간 LCT를 다시 은닉 예치한다.
  // S1은 풀 내부 전송이라 이미 은닉 상태이므로 건너뛴다.
  const c2 = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  if (c2?.status === 'post_shield') {
    if (c2.branch !== 'S1') {
      try {
        const ref = await privacy.shield(user.gov, amount);
        await exec(`UPDATE cancel_requests SET pb_ref=$2 WHERE id=$1`, [cancelId, ref]);
      } catch (e) {
        await fail('cancel_requests', cancelId, 'post_shield', 'INTERNAL');
        await notifyResolved(cancelId);
        throw e;
      }
    }
    await transition('cancel_requests', cancelId, 'post_shield', 'completed');
    await exec(
      `UPDATE payments SET cancelled_amount = cancelled_amount + $2, updated_at=now()
       WHERE id=$1`,
      [c2.payment_id, String(amount)],
    );
    await notifyResolved(cancelId);
  }
}

async function runBranch(
  branch: CancelBranch,
  user: ActorWallets,
  merchant: ActorWallets,
  amount: bigint,
  ref: string,
): Promise<void> {
  switch (branch) {
    /**
     * S1 — 가맹점 풀 계정에 LCT가 있는 상태. 결제의 정확한 역전송.
     * 온체인 트랜잭션이 발생하지 않아 취소의 존재·금액이 공개되지 않고 가스도 최소다.
     * 정상 흐름에서는 이 경로가 압도적으로 많다.
     */
    case 'S1':
      await privacy.send(merchant.gov, user.gov, amount, { cancelRef: ref });
      return;

    /** S2 — 가맹점이 unshield했지만 아직 redeem 전. LCT만 역이동, 실자금 이동 없음 */
    case 'S2':
      await submit({
        relayer: 'relayerB',
        to: config.addr.exchange,
        abi: ChakExchangeAbi,
        functionName: 'cancelBeforeRedeem',
        args: [user.gov, merchant.gov, amount, ref],
        label: 'cancelBeforeRedeem',
      });
      return;

    /** S3 — 이미 mKRW로 상환받은 상태. 가맹점 mKRW에서 차감하고 동액 LCT 재발행 */
    case 'S3':
      await submit({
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

// ─── 5) 타임아웃 스윕 ───────────────────────────────────────────────

/** 가맹점이 일정 시간 내 응답하지 않으면 자동으로 expired 처리된다 */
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
