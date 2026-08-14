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

/**
 * 지금 재개 중인 항목.
 *
 * 스윕은 5초마다 도는데 재개 한 번이 그보다 오래 걸릴 수 있다(PB 완료를 기다리는
 * 동안 수십 초). 그 사이 다음 스윕이 같은 행을 다시 집어 같은 작업이 여러 겹으로
 * 쌓였다 — 한 충전에 '복구 재개'가 세 번 찍힌 이유다. 단계가 멱등이라 결과가
 * 틀어지진 않지만, PB 호출과 RPC 조회를 헛되이 배로 늘린다.
 *
 * 행 단위로만 막는다. 스윕 자체를 직렬화하면 느린 행 하나가 나머지 복구를
 * 전부 붙잡는다.
 */
const inFlight = new Set<string>();

async function resumeOnce(key: string, run: () => Promise<void>): Promise<boolean> {
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  try {
    await run();
    return true;
  } finally {
    inFlight.delete(key);
  }
}

/**
 * 이 시간 넘게 진척이 없으면 버려진 작업으로 보고 재개한다.
 *
 * 10초였을 때는 정상 충전(은닉 예치까지 12~18초)이 매번 이 문턱에 걸려, 살아
 * 있는 요청 옆에서 스윕이 같은 일을 한 번 더 했다. 스윕은 크래시로 주인을 잃은
 * 작업을 줍는 장치이지 진행 중인 요청과 경주하는 장치가 아니므로, 정상 소요보다
 * 확실히 길게 잡는다. 대가는 진짜로 끊긴 작업의 복구가 그만큼 늦어지는 것뿐이다.
 */
const STALE_MS = 30_000;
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
        if (await resumeOnce(`${table}:${r.id}`, () => resume(r.id))) {
          resumed += 1;
          logger.info({ table, id: r.id, from: r.status }, 'recovery resumed');
        }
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
      if (await resumeOnce(`provisioning:${j.actor_id}`, () => resumeProvisioning(j.actor_id))) {
        resumed += 1;
        logger.info({ actorId: j.actor_id, from: j.status }, 'provisioning resumed');
      }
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
