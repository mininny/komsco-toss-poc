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
 * Charge (spec §4.1, §10.2)
 *
 *   created → chain_submitted → chain_confirmed → shield_submitted → completed
 *
 * 1) ChakExchange.charge — 90% personal wallet + 10% subsidy budget → 100% LCT minted
 * 2) Shield the minted LCT into the privacy pool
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

  // Respond once minting lands. Collateral is deposited and the LCT is in the
  // user's gov wallet by then, so /me/balance (shielded + public) is already
  // correct. The remaining shield just moves that balance into the pool — no
  // reason to hold the user at a spinner for 15s.
  await issueOnChain(createdId).catch((e) =>
    logger.error({ err: e, id: createdId }, 'charge failed'),
  );

  const out = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [createdId]);
  void shieldCharge(createdId).catch((e) =>
    logger.error({ err: e, id: createdId }, 'charge shield failed (sweeper will resume)'),
  );
  return present(out!);
}

/** Step-wise resume — the recovery sweep re-enters from wherever it stopped (spec §8.5). */
export async function resumeCharge(id: string): Promise<void> {
  await issueOnChain(id);
  await shieldCharge(id);
}

/** Step 1: deposit collateral and mint LCT (created → chain_confirmed). */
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
        // Already applied on-chain — converge to success
        await transition('charges', id, 'chain_submitted', 'chain_confirmed');
      } else {
        await fail('charges', id, ['created', 'chain_submitted'], mapContractError(rev.errorName));
        throw new AppError(mapContractError(rev.errorName), 400);
      }
    }
  }
}

/** Step 2: shield into the pool (chain_confirmed → completed). Runs in the background. */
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
      const pbRef = await privacy.shield(actor.gov, BigInt(c3.gross_amount), `charge:${id}:shield`);
      crashPoint('charge.after_shield');
      await transition('charges', id, 'shield_submitted', 'completed', { shield_ref: pbRef });
      await publishBoth(topics.user(c3.actor_id), {
        type: 'charge.completed',
        chargeId: id,
        amount: String(c3.gross_amount),
      });
    } catch (e) {
      if (e instanceof ChainPending) return;
      // Unknown infrastructure errors must not become terminal failures. Re-running
      // under the same operation id converges to exactly one result in the PB/Mock
      // adapter and txQueue.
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
