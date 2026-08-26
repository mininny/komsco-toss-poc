import { TERMINAL } from '@chak/shared';
import { q } from '../db/index.ts';
import { logger } from '../lib/logger.ts';
import { resumeCharge } from '../domain/charge.ts';
import { resumePayment } from '../domain/payment.ts';
import { resumeRedemption, resumeWithdrawal } from '../domain/settlement.ts';
import { resumeCancel, expireStaleCancels } from '../domain/cancel.ts';
import { resumeProvisioning } from '../domain/provisioning.ts';
import { forceRecover } from '../domain/admin.ts';
import { privacy } from '../privacy/index.ts';
import type { Address } from '@chak/shared';

/**
 * Recovery sweep (spec §8.5).
 *
 * Every flow is a state machine that persists its state at each step. Transitions
 * use optimistic locking, so double execution is impossible, and a server that dies
 * mid-step resumes from where it stopped on restart.
 *
 * This is why the "payment incomplete" case disappears — no network-level
 * cancellation or automatic rollback is needed. A transaction either confirmed or
 * never happened.
 */

const RESUMERS: Record<string, (id: string) => Promise<void>> = {
  charges: resumeCharge,
  payments: resumePayment,
  redemptions: resumeRedemption,
  withdrawals: resumeWithdrawal,
  cancel_requests: resumeCancel,
};

/**
 * Items currently being resumed.
 *
 * The sweep runs every 5s but one resume can take far longer (tens of seconds
 * waiting on PB). The next sweep then picked up the same row and stacked duplicate
 * work — that is why one charge logged 'recovery resumed' three times. Steps are
 * idempotent so results stay correct, but PB calls and RPC reads double for nothing.
 *
 * Guarded per row only. Serializing the sweep itself would let one slow row hold
 * up every other recovery.
 */
const inFlight = new Map<string, number>();

/**
 * Longest a single resume is credited as 'in progress'.
 *
 * Relying on finally alone lets one resume that never returns lock its row for the
 * life of the process. That path existed: an unbounded PB status watch never
 * settled its promise, so the sweep meant to rescue that payment was blocked by it.
 * The deadline now lives in the domain (payment.ts waitFor), but the sweep does not
 * trust anyone else's deadline and must be able to free itself.
 *
 * Set generously. Crossing this threshold is incident cleanup, not routine, and
 * every step is idempotent so overlapping runs give the same result.
 */
const IN_FLIGHT_CEILING_MS = 5 * 60_000;

async function resumeOnce(key: string, run: () => Promise<void>): Promise<boolean> {
  const startedAt = inFlight.get(key);
  if (startedAt !== undefined) {
    if (Date.now() - startedAt < IN_FLIGHT_CEILING_MS) return false;
    logger.warn({ key, heldMs: Date.now() - startedAt }, 'recovery slot reclaimed');
  }
  inFlight.set(key, Date.now());
  try {
    await run();
    return true;
  } finally {
    inFlight.delete(key);
  }
}

/**
 * No progress for this long means the work is orphaned and gets resumed.
 *
 * At 10s, a normal charge (12-18s through the shielded deposit) crossed the
 * threshold every time and the sweep redid the work alongside a live request. The
 * sweep exists to pick up work orphaned by a crash, not to race requests in flight,
 * so keep it comfortably above normal duration. The only cost is that genuinely
 * broken work is recovered later.
 */
const STALE_MS = 30_000;
// Account provisioning takes 3-5 on-chain transactions, so it normally runs longer.
// Extra headroom keeps the sweep from cutting in on work still in progress.
const PROVISION_STALE_MS = 60_000;

export async function sweepOnce(): Promise<number> {
  let resumed = 0;

  for (const [table, resume] of Object.entries(RESUMERS)) {
    const terminal = TERMINAL[table]!;
    const rows = await q<{ id: string; status: string }>(
      `SELECT id, status FROM ${table}
       WHERE status <> ALL($1) AND updated_at < now() - ($2 || ' milliseconds')::interval
       ORDER BY updated_at ASC LIMIT 50`,
      [terminal, String(STALE_MS)],
    );
    for (const r of rows) {
      try {
        if (await resumeOnce(`${table}:${r.id}`, () => resume(r.id))) {
          resumed += 1;
          logger.info({ table, id: r.id, from: r.status }, 'recovery resumed');
        }
      } catch (e) {
        logger.error({ err: e, table, id: r.id }, 'recovery failed');
      }
    }
  }

  // Runtime account provisioning — unlike other flows the PK is actor_id, so this
  // needs its own query. Every step is idempotent, so rescanning from the start is safe.
  const jobs = await q<{ actor_id: string; status: string }>(
    `SELECT actor_id, status FROM provisioning_jobs
     WHERE status NOT IN ('completed') AND updated_at < now() - ($1 || ' milliseconds')::interval
     ORDER BY updated_at ASC LIMIT 20`,
    [String(PROVISION_STALE_MS)],
  );
  for (const j of jobs) {
    try {
      if (await resumeOnce(`provisioning:${j.actor_id}`, () => resumeProvisioning(j.actor_id))) {
        resumed += 1;
        logger.info({ actorId: j.actor_id, from: j.status }, 'provisioning resumed');
      }
    } catch (e) {
      logger.error({ err: e, actorId: j.actor_id }, 'provisioning resume failed');
    }
  }

  // PB operations that finished without leaving a transaction hash. A shielded
  // transfer is answered at preconfirmed and the pool transaction's hash only comes
  // with the completed status, so a cancel's reverse leg and a redemption's payout
  // transfer never went back for it — the audit log had nothing to link on exactly
  // those two rows. The adapter chases it as each transfer is made now, but that
  // dies with the process and does nothing for what is already stored.
  try {
    const filled = await privacy.reconcilePending();
    if (filled) logger.info({ filled }, 'pb transaction traces recovered');
  } catch (e) {
    logger.error({ err: e }, 'pb trace reconcile failed');
  }

  const recoveries = await q<{
    operation_key: string;
    from_addr: Address;
    to_addr: Address;
    amount: string;
    reason: string;
  }>(
    `SELECT operation_key, from_addr, to_addr, amount::text, reason FROM recovery_jobs
     WHERE status <> 'completed'
       AND updated_at < now() - ($1 || ' milliseconds')::interval
     ORDER BY updated_at ASC LIMIT 20`,
    [String(STALE_MS)],
  );
  for (const recovery of recoveries) {
    try {
      const ran = await resumeOnce(`recovery:${recovery.operation_key}`, () =>
        forceRecover(
          recovery.from_addr,
          recovery.to_addr,
          BigInt(recovery.amount),
          recovery.reason,
          recovery.operation_key,
        ).then(() => {}),
      );
      if (ran) resumed += 1;
    } catch (e) {
      logger.error({ err: e, from: recovery.from_addr }, 'force recovery resume failed');
    }
  }

  await expireStaleCancels();
  return resumed;
}

let timer: NodeJS.Timeout | null = null;

export function startSweeper(intervalMs = 5_000): void {
  // Once right after boot, then on the interval
  void sweepOnce().catch((e) => logger.error({ err: e }, 'initial sweep failed'));
  timer = setInterval(() => {
    void sweepOnce().catch((e) => logger.error({ err: e }, 'sweep failed'));
  }, intervalMs);
  timer.unref();
}

export function stopSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
