import { keccak256, toHex } from 'viem';
import { ChakExchangeAbi, splitCharge } from '@chak/shared';
import { q1, exec } from '../db/index.ts';
import { config } from '../config.ts';
import { submit, toChainRevert, ChainRevert } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import { transition, fail } from '../lib/machine.ts';
import { AppError, mapContractError, isAlreadyProcessed } from '../lib/errors.ts';
import { publishBoth, topics } from '../realtime/sse.ts';
import { loadActor } from '../lib/auth.ts';
import { logger } from '../lib/logger.ts';

/**
 * 충전 (spec §4.1, §10.2)
 *
 *   created → chain_submitted → chain_confirmed → shield_submitted → completed
 *
 * 1) ChakExchange.charge — 개인지갑 90% + 할인예산 10% → 100% LCT 발행
 * 2) 발행된 LCT를 프라이버시 풀에 예치(shield)
 */
export async function createCharge(actorId: string, gross: bigint) {
  const actor = await loadActor(actorId);
  const { payerAmount, subsidyAmount } = splitCharge(gross, config.app.discountRateBps);

  const row = await q1<{ id: string }>(
    `INSERT INTO charges (actor_id, gross_amount, payer_amount, subsidy_amount, status, onchain_ref)
     VALUES ($1,$2,$3,$4,'created','pending') RETURNING id`,
    [actorId, String(gross), String(payerAmount), String(subsidyAmount)],
  );
  const id = row!.id;
  const ref = keccak256(toHex(id));
  await exec(`UPDATE charges SET onchain_ref=$2 WHERE id=$1`, [id, ref]);

  await resumeCharge(id).catch((e) => logger.error({ err: e, id }, 'charge failed'));

  const out = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  return present(out!);
}

/** 단계별 재개 — 복구 스윕이 중단 지점부터 다시 부른다 (spec §8.5) */
export async function resumeCharge(id: string): Promise<void> {
  const c = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  if (!c || ['completed', 'failed'].includes(c.status)) return;
  const actor = await loadActor(c.actor_id);

  if (c.status === 'created') {
    if (!(await transition('charges', id, 'created', 'chain_submitted'))) return;
    try {
      const r = await submit({
        relayer: 'relayerA',
        to: config.addr.exchange,
        abi: ChakExchangeAbi,
        functionName: 'charge',
        args: [actor.personal, actor.gov, BigInt(c.gross_amount), c.onchain_ref],
        label: 'charge',
      });
      await transition('charges', id, 'chain_submitted', 'chain_confirmed', {
        chain_tx_id: r.txId,
      });
    } catch (e) {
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

  const c2 = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  if (c2?.status === 'chain_confirmed') {
    if (!(await transition('charges', id, 'chain_confirmed', 'shield_submitted'))) return;
    try {
      const pbRef = await privacy.shield(actor.gov, BigInt(c2.gross_amount));
      await transition('charges', id, 'shield_submitted', 'completed', { shield_ref: pbRef });
      await publishBoth(topics.user(c2.actor_id), {
        type: 'charge.completed',
        chargeId: id,
        amount: String(c2.gross_amount),
      });
    } catch (e) {
      await fail('charges', id, 'shield_submitted', 'INTERNAL');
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
