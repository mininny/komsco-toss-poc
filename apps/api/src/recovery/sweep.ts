import { TERMINAL } from '@chak/shared';
import { q } from '../db/index.ts';
import { logger } from '../lib/logger.ts';
import { resumeCharge } from '../domain/charge.ts';
import { resumePayment } from '../domain/payment.ts';
import { resumeRedemption, resumeWithdrawal } from '../domain/settlement.ts';
import { resumeCancel, expireStaleCancels } from '../domain/cancel.ts';
import { resumeProvisioning } from '../domain/provisioning.ts';
import { forceRecover } from '../domain/admin.ts';
import type { Address } from '@chak/shared';

/**
 * 복구 스윕 (spec §8.5).
 *
 * 모든 플로우는 단계마다 상태를 DB에 남기는 상태머신이다. 상태 전이는 낙관적
 * 잠금이라 이중 실행이 불가능하고, 서버가 어느 단계에서 죽어도 재기동 시
 * 중단 지점부터 재개한다.
 *
 * 이것이 "결제 미완료" 케이스가 소멸하는 근거다 — 현행의 망 취소(자동 롤백)가
 * 필요 없다. 트랜잭션은 확정되거나 미발생 둘 중 하나다.
 */

const RESUMERS: Record<string, (id: string) => Promise<void>> = {
  charges: resumeCharge,
  payments: resumePayment,
  redemptions: resumeRedemption,
  withdrawals: resumeWithdrawal,
  cancel_requests: resumeCancel,
};

const STALE_MS = 10_000;
// 계정 생성은 온체인 트랜잭션이 3~5건이라 정상 소요가 더 길다. 진행 중인 작업을
// 스윕이 가로채지 않도록 여유를 크게 준다.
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
        await resume(r.id);
        resumed += 1;
        logger.info({ table, id: r.id, from: r.status }, 'recovery resumed');
      } catch (e) {
        logger.error({ err: e, table, id: r.id }, 'recovery failed');
      }
    }
  }

  // 런타임 계정 생성 — 다른 플로우와 달리 PK가 actor_id라 전용 조회를 쓴다.
  // 단계가 전부 멱등이라 처음부터 다시 훑어도 안전하다.
  const jobs = await q<{ actor_id: string; status: string }>(
    `SELECT actor_id, status FROM provisioning_jobs
     WHERE status NOT IN ('completed') AND updated_at < now() - ($1 || ' milliseconds')::interval
     ORDER BY updated_at ASC LIMIT 20`,
    [String(PROVISION_STALE_MS)],
  );
  for (const j of jobs) {
    try {
      await resumeProvisioning(j.actor_id);
      resumed += 1;
      logger.info({ actorId: j.actor_id, from: j.status }, 'provisioning resumed');
    } catch (e) {
      logger.error({ err: e, actorId: j.actor_id }, 'provisioning resume failed');
    }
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
      await forceRecover(
        recovery.from_addr,
        recovery.to_addr,
        BigInt(recovery.amount),
        recovery.reason,
        recovery.operation_key,
      );
      resumed += 1;
    } catch (e) {
      logger.error({ err: e, from: recovery.from_addr }, 'force recovery resume failed');
    }
  }

  await expireStaleCancels();
  return resumed;
}

let timer: NodeJS.Timeout | null = null;

export function startSweeper(intervalMs = 5_000): void {
  // 부팅 직후 1회 + 주기 실행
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
