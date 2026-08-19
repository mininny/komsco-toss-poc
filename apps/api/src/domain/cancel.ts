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

/**
 * 아직 결말이 나지 않은 취소 — 금액이 예약된 상태들.
 *
 * 결제의 남은 취소 가능액(requestCancel)과 가맹점의 소프트 홀드
 * (settlement.pendingCancelTotal)는 반드시 같은 목록을 봐야 한다. 한쪽에만
 * awaiting_funds가 빠져 있어, 승인은 받았지만 자금을 기다리는 금액이 남은
 * 취소 가능액에서 통째로 사라졌다 — 같은 결제를 두 번 전액 환불할 수 있었고,
 * 두 번째 환불은 온체인 이동을 마친 뒤에야 마감 불변식에서 걸려 가맹점만
 * 돈을 잃었다.
 */
export const OPEN_CANCEL_STATUSES = [
  'pending_approval',
  'approved',
  'awaiting_funds',
  'executing',
  'post_shield',
] as const;

// ─── 1) 요청 생성 ───────────────────────────────────────────────────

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
        existing.user_id !== userId || existing.payment_id !== paymentId
        || BigInt(existing.amount) !== amount
      ) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      return present(existing);
    }
  }
  // payment 행을 잠근 상태에서 가용액 계산과 요청 생성을 끝낸다. 서로 다른
  // idempotency key로 동시에 들어온 부분 취소도 이 임계구역을 순서대로 통과한다.
  const created = await tx(async (c) => {
    const payment = await c.query<any>(`SELECT * FROM payments WHERE id=$1 FOR UPDATE`, [paymentId]);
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
      [id, paymentId, userId, p.merchant_id, String(amount), reason ?? null, onchainRef,
       String(config.app.cancelTimeoutSec)],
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

// ─── 2) 가맹점 승인 / 거절 ──────────────────────────────────────────

export async function decideCancel(merchantId: string, cancelId: string, approve: boolean) {
  const decision = await tx(async (db) => {
    const selected = await db.query<any>(
      `SELECT * FROM cancel_requests WHERE id=$1 FOR UPDATE`,
      [cancelId],
    );
    const c = selected.rows[0];
    if (!c) throw new AppError('NOT_FOUND', 404);
    if (c.merchant_id !== merchantId) throw new AppError('FORBIDDEN', 403);
    if (c.status !== 'pending_approval') return { status: c.status, changed: false };

    // 만료 스위퍼와 승인 요청의 경합도 동일 row lock 아래서 결정한다. 만료시각 뒤에
    // 도착한 승인이 먼저 실행됐다는 이유로 자금 이동을 시작할 수 없다.
    if (new Date(c.expires_at).getTime() <= Date.now()) {
      await transitionWithClient(db, 'cancel_requests', cancelId, 'pending_approval', 'expired', {
        failure_code: 'MERCHANT_NO_RESPONSE',
      });
      return { status: 'expired', changed: true };
    }

    const status = approve ? 'approved' : 'rejected';
    await transitionWithClient(db, 'cancel_requests', cancelId, 'pending_approval', status, {
      decided_by: merchantId,
      ...(approve
        ? { approved_at: new Date() }
        : { failure_code: 'MERCHANT_REJECTED' }),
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
  let c = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  if (!c || ['completed', 'rejected', 'expired', 'failed'].includes(c.status)) return;

  const merchant = await loadActor(c.merchant_id);
  const user = await loadActor(c.user_id);
  const amount = BigInt(c.amount);

  // 분기 판정은 요청 시점이 아니라 실행 시점에 한다 (D6).
  //
  // 가맹점에 지금 돈이 없다면(S4) 예전에는 여기서 영구 실패로 끝냈다. 하지만 그건
  // '영영 못 준다'가 아니라 '아직 없다'일 뿐이다 — 다음 결제 한 건만 들어와도 줄 수
  // 있다. 그래서 실패 대신 자금 대기(awaiting_funds)에 세워 두고, 복구 스윕이 5초마다
  // 다시 분기를 재 보다가 돈이 생긴 순간 그대로 실행한다. 그동안 그 금액은
  // pendingCancelTotal의 보류분에 잡혀 가맹점이 먼저 빼 갈 수 없다.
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
      // 재분기 끝에 다시 돈이 비었다 — 끝내지 말고 자금 대기로 돌려보낸다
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
          // 잔액 경합만 한 번 재분기한다. 정책/동결/인프라 오류를 다른 자금
          // 경로로 우회하지 않는다.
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

  // 사용자에게 돌아간 LCT를 다시 은닉 예치한다.
  // S1은 풀 내부 전송이라 이미 은닉 상태이므로 건너뛴다.
  const c2 = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [cancelId]);
  if (c2?.status === 'post_shield') {
    if (c2.branch !== 'S1') {
      try {
        const ref = await privacy.shield(user.gov, amount, `cancel:${cancelId}:shield`);
        crashPoint('cancel.after_shield');
        await exec(`UPDATE cancel_requests SET pb_ref=$2 WHERE id=$1`, [cancelId, ref]);
      } catch (e) {
        if (e instanceof ChainPending) return;
        // 환불 자산은 이미 사용자 공개 잔액으로 이동했다. 여기서 failed로 바꾸면
        // 예약이 풀려 같은 금액을 다시 환불할 수 있으므로 post_shield에 유지한다.
        throw e;
      }
    }
    // 외부 자산 이동이 끝난 뒤의 두 DB 변경은 반드시 함께 커밋한다. 요청 생성 시
    // payment 잠금으로 금액을 예약했으므로 여기서 제약 위반이 나면 데이터 손상 신호다.
    const finalized = await tx(async (db) => {
      const moved = await transitionWithClient(
        db, 'cancel_requests', cancelId, 'post_shield', 'completed',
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
     * S1 — 가맹점 풀 계정에 LCT가 있는 상태. 결제의 정확한 역전송.
     * 온체인 트랜잭션이 발생하지 않아 취소의 존재·금액이 공개되지 않고 가스도 최소다.
     * 정상 흐름에서는 이 경로가 압도적으로 많다.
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

    /** S2 — 가맹점이 unshield했지만 아직 redeem 전. LCT만 역이동, 실자금 이동 없음 */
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

    /** S3 — 이미 mKRW로 상환받은 상태. 가맹점 mKRW에서 차감하고 동액 LCT 재발행 */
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
  if (String((error as Error)?.message ?? '').includes('insufficient shielded balance')) return true;
  return ['InsufficientMerchantFunds', 'ERC20InsufficientBalance'].includes(
    revert.errorName ?? '',
  );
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
