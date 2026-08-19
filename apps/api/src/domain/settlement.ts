import { keccak256, toHex } from 'viem';
import { ChakExchangeAbi, KRWMockAbi, payoutLimits } from '@chak/shared';
import { q1, q, exec } from '../db/index.ts';
import { config } from '../config.ts';
import { submit, toChainRevert, ChainPending, ChainRevert } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import { transition, fail } from '../lib/machine.ts';
import { AppError, mapContractError, isAlreadyProcessed } from '../lib/errors.ts';
import { publishBoth, topics } from '../realtime/sse.ts';
import { loadActor } from '../lib/auth.ts';
import { krw } from '../chain/client.ts';
import { accountFromEncrypted } from '../chain/keystore.ts';
import { logger } from '../lib/logger.ts';
import { crashPoint } from '../lib/chaos.ts';
import { OPEN_CANCEL_STATUSES } from './cancel.ts';

/**
 * 정산 / 출금 (spec §4.3, §4.4, §10.4)
 *
 * 정산:  created → unshield_submitted → unshielded → redeem_submitted → completed
 * 출금:  created → submitted → completed
 */

// ─── 소프트 홀드 (spec §5.4, D6) ────────────────────────────────────
// 아직 결말이 나지 않은 취소 금액만큼 인출 가능액을 차감한다.
// 운영자 담보금 적립이 아니라 가맹점 자기 자금의 인출 순서 조정일 뿐이다.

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
  const [shielded, openLct, mkrw, personalMkrw, hold, pendingCount] = await Promise.all([
    privacy.balanceOf(m.gov),
    (async () => {
      const { lct } = await import('../chain/client.ts');
      return (await lct.read.balanceOf([m.gov])) as bigint;
    })(),
    krw.read.balanceOf([m.gov]) as Promise<bigint>,
    // 출금 지갑에 실제로 쌓인 돈. 가맹점 앱의 '출금 지갑' 칸이 여태 정산 지갑의
    // 원화를 적고 있어서, 출금이 끝날 때마다 0원으로 되돌아갔다.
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

// ─── 정산 ───────────────────────────────────────────────────────────

export async function createRedemption(merchantId: string, amount: bigint, requestedId?: string) {
  if (requestedId) {
    const existing = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [requestedId]);
    if (existing) {
      if (existing.merchant_id !== merchantId || BigInt(existing.amount) !== amount) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      await resumeRedemption(existing.id);
      return presentRedemption((await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [existing.id]))!);
    }
  }
  const s = await merchantSummary(merchantId);
  if (BigInt(s.redeemable) < amount) {
    throw new AppError('AMOUNT_HELD_BY_PENDING_CANCEL', 409, {
      redeemable: s.redeemable,
      softHold: s.softHold,
      requested: String(amount),
    });
  }

  const id = requestedId ?? crypto.randomUUID();
  const row = await q1<{ id: string }>(
    `INSERT INTO redemptions (id, merchant_id, amount, status, onchain_ref)
     VALUES ($1,$2,$3,'created',$4) RETURNING id`,
    [id, merchantId, String(amount), keccak256(toHex(id))],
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

  // 1) 풀에서 인출 (공개 트랜잭션, 훅 통과)
  if (r.status === 'created') {
    const openLct = (await (await import('../chain/client.ts')).lct.read.balanceOf([
      m.gov,
    ])) as bigint;
    const toUnshield = amount > openLct ? amount - openLct : 0n;
    const shielded = await privacy.balanceOf(m.gov);
    if (shielded < toUnshield) {
      await fail('redemptions', id, 'created', 'INSUFFICIENT_BALANCE');
      throw new AppError('INSUFFICIENT_BALANCE', 400);
    }
    await transition('redemptions', id, 'created', 'unshield_submitted', {
      unshield_amount: String(toUnshield),
    });
    r = await q1<any>(`SELECT * FROM redemptions WHERE id=$1`, [id]);
  }

  if (r?.status === 'unshield_submitted') {
    try {
      const toUnshield = BigInt(r.unshield_amount ?? r.amount);
      if (toUnshield > 0n) {
        const ref = await privacy.unshield(m.gov, toUnshield, `redemption:${id}:unshield`);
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

  // 2) LCT 소각 → 동액 mKRW 지급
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
        args: [m.gov, amount, r3.onchain_ref],
        label: 'redeem',
      });
      crashPoint('redemption.after_redeem');
      await transition('redemptions', id, 'redeem_submitted', 'completed', { chain_tx_id: tx.txId });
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
    createdAt: r.created_at,
  };
}

// ─── 출금 (정산지갑 → 개인지갑) ─────────────────────────────────────

export async function createWithdrawal(merchantId: string, amount: bigint, requestedId?: string) {
  if (requestedId) {
    const existing = await q1<any>(`SELECT * FROM withdrawals WHERE id=$1`, [requestedId]);
    if (existing) {
      if (existing.merchant_id !== merchantId || BigInt(existing.amount) !== amount) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      await resumeWithdrawal(existing.id);
      return presentWithdrawal((await q1<any>(`SELECT * FROM withdrawals WHERE id=$1`, [existing.id]))!);
    }
  }
  const s = await merchantSummary(merchantId);
  if (BigInt(s.withdrawable) < amount) {
    throw new AppError('AMOUNT_HELD_BY_PENDING_CANCEL', 409, {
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
 * 출금은 정산 지갑 → 개인 지갑의 일반 전송이다. 정산 지갑은 허용 목록 밖이라
 * 직접 제출할 수 없으므로 릴레이어가 transferFrom으로 대행한다.
 *
 * 이때 spender는 Exchange가 아니라 릴레이어여야 한다 — Exchange 앞으로 준
 * 승인은 Exchange 자신이 호출할 때만 쓸 수 있기 때문이다. 따라서 정산 지갑은
 * mKRW 승인을 두 곳에 준다:
 *   → Exchange  : cancelAfterRedeem (Exchange가 내부에서 transferFrom)
 *   → RELAYER_A : 출금 (릴레이어가 직접 transferFrom)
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
      // 정산 지갑 키로 서명하되 제출은 릴레이어가 — permit 방식이 아니라
      // 정산지갑이 Exchange에 이미 무한 승인을 준 상태이므로 transferFrom을 쓴다.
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
