import { keccak256, toHex } from 'viem';
import { ChakExchangeAbi, splitCharge } from '@chak/shared';
import { q1 } from '../db/index.ts';
import { config } from '../config.ts';
import { submit, toChainRevert, ChainPending, ChainRevert } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import { transition, fail } from '../lib/machine.ts';
import { AppError, mapContractError, isAlreadyProcessed } from '../lib/errors.ts';
import { publishBoth, topics } from '../realtime/sse.ts';
import { loadActor } from '../lib/auth.ts';
import { logger } from '../lib/logger.ts';
import { crashPoint } from '../lib/chaos.ts';

/**
 * 충전 (spec §4.1, §10.2)
 *
 *   created → chain_submitted → chain_confirmed → shield_submitted → completed
 *
 * 1) ChakExchange.charge — 개인지갑 90% + 할인예산 10% → 100% LCT 발행
 * 2) 발행된 LCT를 프라이버시 풀에 예치(shield)
 */
export async function createCharge(actorId: string, gross: bigint, requestedId?: string) {
  if (requestedId) {
    const existing = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [requestedId]);
    if (existing) {
      if (existing.actor_id !== actorId || BigInt(existing.gross_amount) !== gross) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      await resumeCharge(existing.id);
      return present((await q1<any>(`SELECT * FROM charges WHERE id=$1`, [existing.id]))!);
    }
  }
  const actor = await loadActor(actorId);
  const { payerAmount, subsidyAmount } = splitCharge(gross, config.app.discountRateBps);
  const id = requestedId ?? crypto.randomUUID();
  const ref = keccak256(toHex(id));

  const row = await q1<{ id: string }>(
    `INSERT INTO charges
       (id, actor_id, gross_amount, payer_amount, subsidy_amount, status, onchain_ref)
     VALUES ($1,$2,$3,$4,$5,'created',$6) RETURNING id`,
    [id, actorId, String(gross), String(payerAmount), String(subsidyAmount), ref],
  );
  const createdId = row!.id;

  // 발행까지만 기다렸다가 응답한다. 이 시점에 이미 담보가 예치되고 LCT가
  // 사용자 지자체 지갑에 들어와 있어 잔액(/me/balance = 은닉분 + 공개분)이
  // 정확하다. 남은 은닉 예치는 같은 잔액을 풀 안으로 옮기는 일이라 사용자를
  // 15초 넘게 스피너 앞에 세워 둘 이유가 없다.
  await issueOnChain(createdId).catch((e) => logger.error({ err: e, id: createdId }, 'charge failed'));

  const out = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [createdId]);
  void shieldCharge(createdId).catch((e) =>
    logger.error({ err: e, id: createdId }, 'charge shield failed (sweeper will resume)'),
  );
  return present(out!);
}

/** 단계별 재개 — 복구 스윕이 중단 지점부터 다시 부른다 (spec §8.5) */
export async function resumeCharge(id: string): Promise<void> {
  await issueOnChain(id);
  await shieldCharge(id);
}

/** 1단계: 담보 예치 + LCT 발행 (created → chain_confirmed) */
async function issueOnChain(id: string): Promise<void> {
  let c = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  if (!c || ['completed', 'failed'].includes(c.status)) return;
  const actor = await loadActor(c.actor_id);

  if (c.status === 'created') {
    await transition('charges', id, 'created', 'chain_submitted');
    c = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  }

  if (c?.status === 'chain_submitted') {
    try {
      const r = await submit({
        operationKey: `charge:${id}:issue`,
        relayer: 'relayerA',
        to: config.addr.exchange,
        abi: ChakExchangeAbi,
        functionName: 'charge',
        args: [actor.personal, actor.gov, BigInt(c.gross_amount), c.onchain_ref],
        label: 'charge',
      });
      crashPoint('charge.after_issue');
      await transition('charges', id, 'chain_submitted', 'chain_confirmed', {
        chain_tx_id: r.txId,
      });
    } catch (e) {
      if (e instanceof ChainPending) return;
      const rev = e instanceof ChainRevert ? e : toChainRevert(e);
      if (isAlreadyProcessed(rev.errorName)) {
        // 이미 온체인에 반영됨 — 성공으로 수렴
        await transition('charges', id, 'chain_submitted', 'chain_confirmed');
      } else {
        await fail('charges', id, ['created', 'chain_submitted'], mapContractError(rev.errorName));
        throw new AppError(mapContractError(rev.errorName), 400);
      }
    }
  }

}

/** 2단계: 은닉 예치 (chain_confirmed → completed). 응답을 붙잡지 않고 뒤에서 돈다 */
async function shieldCharge(id: string): Promise<void> {
  const c0 = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  if (!c0 || ['completed', 'failed'].includes(c0.status)) return;
  const actor = await loadActor(c0.actor_id);

  const c2 = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  if (c2?.status === 'chain_confirmed') {
    await transition('charges', id, 'chain_confirmed', 'shield_submitted');
  }

  const c3 = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  if (c3?.status === 'shield_submitted') {
    try {
      const pbRef = await privacy.shield(
        actor.gov,
        BigInt(c3.gross_amount),
        `charge:${id}:shield`,
      );
      crashPoint('charge.after_shield');
      await transition('charges', id, 'shield_submitted', 'completed', { shield_ref: pbRef });
      await publishBoth(topics.user(c3.actor_id), {
        type: 'charge.completed',
        chargeId: id,
        amount: String(c3.gross_amount),
      });
    } catch (e) {
      if (e instanceof ChainPending) return;
      // 알 수 없는 인프라 오류는 terminal failure로 바꾸지 않는다. 같은 operation
      // id로 재실행하면 PB/Mock 어댑터와 txQueue가 정확히 한 번의 결과로 수렴한다.
      throw e;
    }
  }
}

export function present(c: any) {
  return {
    id: c.id,
    grossAmount: c.gross_amount,
    payerAmount: c.payer_amount,
    subsidyAmount: c.subsidy_amount,
    status: c.status,
    failureCode: c.failure_code,
    createdAt: c.created_at,
  };
}
