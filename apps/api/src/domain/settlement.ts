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
import { krw, publicClient } from '../chain/client.ts';
import { awaitHead, confirmedHead, confirmedHeadIsFresh } from '../chain/head.ts';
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

  // 방금 확정시킨 블록을 노드가 아직 못 봤을 수 있다 (chain/head.ts).
  //
  // '출금하기'는 상환 receipt를 받은 그 자리에서 이 요약을 다시 읽는다. 그런데
  // 상환으로 찍힌 mKRW가 아직 보이지 않는 뷰에 닿으면 정산 지갑이 상환 전 잔액으로
  // 읽히고, 바로 뒤 출금 관문이 자기가 방금 만든 돈을 못 찾아 되돌아섰다 — 상환은
  // 이미 체인에 나간 뒤라 원화가 정산 지갑에 갇혔다. 필요한 금액이 딱 맞아떨어지게
  // 계산되므로 한 블록만 늦어도 걸린다.
  //
  // preflight가 시뮬레이션 앞에서 하는 것과 같은 기다림이다. 워터마크가 오래됐으면
  // (=한동안 확정이 없었으면) 확인하지 않으므로 평소 조회에는 왕복이 붙지 않는다.
  if (confirmedHeadIsFresh()) {
    await awaitHead(() => publicClient.getBlockNumber({ cacheTime: 0 }), confirmedHead(),
      { timeoutMs: 2_000 });
  }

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

/**
 * 막힌 이유를 이름 그대로 말한다.
 *
 * 예전에는 두 경우가 한 코드를 썼다 — 취소 보류에 걸린 것과, 그냥 잔액이 모자란
 * 것. 그래서 열려 있는 취소가 하나도 없는 가맹점에게도 '취소 승인 대기 중인 금액이
 * 있어 처리할 수 없습니다'가 떴고, 오지 않을 승인을 기다리게 만들었다.
 *
 * 가르는 기준은 하나다 — 보류가 없었더라면 됐을 일인가. `withoutHold`는 소프트
 * 홀드를 빼기 전의 상한이므로(상환이면 상품권 잔액, 출금이면 정산 지갑 원화),
 * 그것이 요청액을 덮는데도 막혔다면 막은 것은 보류다.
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
    // 보류가 없었다면 상환 상한은 상품권 잔액 전부다
    throw payoutBlocked(BigInt(s.unsettledLct), amount, {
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
    // 보류가 없었다면 출금 상한은 정산 지갑 원화 전부다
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
