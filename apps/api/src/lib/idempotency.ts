import { createHash, randomUUID } from 'node:crypto';
import { pool } from '../db/index.ts';
import { AppError } from './errors.ts';

/**
 * 멱등성 (spec §8.3).
 *
 * 모든 변경 API가 idempotencyKey를 요구한다.
 *   신규        → in_flight 삽입 후 처리, 완료 시 done + 응답 저장
 *   done 재요청 → 저장된 응답을 그대로 반환
 *   fresh in_flight → 409 REQUEST_IN_FLIGHT
 *   stale in_flight → lease takeover and deterministic state-machine resume
 *   해시 불일치 → 422 IDEMPOTENCY_KEY_REUSED
 */
export async function withIdempotency<T>(
  callerId: string,
  key: string,
  request: unknown,
  fn: () => Promise<T>,
): Promise<T> {
  const hash = createHash('sha256').update(JSON.stringify(request ?? {})).digest('hex');
  const leaseToken = randomUUID();
  const c = await pool.connect();
  try {
    const ins = await c.query(
      `INSERT INTO idempotency_keys (caller_id, key, request_hash, status, lease_token)
       VALUES ($1,$2,$3,'in_flight',$4) ON CONFLICT (caller_id, key) DO NOTHING`,
      [callerId, key, hash, leaseToken],
    );

    if (ins.rowCount === 0) {
      const prev = await c.query<{
        status: string;
        request_hash: string;
        response_json: unknown;
        updated_at: Date;
      }>(
        `SELECT status, request_hash, response_json, updated_at FROM idempotency_keys
         WHERE caller_id=$1 AND key=$2`,
        [callerId, key],
      );
      const row = prev.rows[0]!;
      if (row.request_hash !== hash) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      if (row.status === 'in_flight') {
        // 죽은 프로세스가 남긴 lease는 인계한다. 도메인 엔티티 ID도 같은
        // caller/key에서 결정되므로 fn 재실행은 기존 상태머신을 resume한다.
        const taken = await c.query(
          `UPDATE idempotency_keys SET lease_token=$3, updated_at=now()
           WHERE caller_id=$1 AND key=$2 AND status='in_flight'
             AND updated_at < now() - interval '30 seconds'`,
          [callerId, key, leaseToken],
        );
        if (taken.rowCount === 0) throw new AppError('REQUEST_IN_FLIGHT', 409);
      } else {
        return row.response_json as T;
      }
    }
  } finally {
    c.release();
  }

  try {
    const out = await fn();
    await pool.query(
      `UPDATE idempotency_keys SET status='done', response_json=$3, updated_at=now()
       WHERE caller_id=$1 AND key=$2 AND lease_token=$4`,
      [callerId, key, JSON.stringify(out ?? null), leaseToken],
    );
    return out;
  } catch (e) {
    // 실패한 요청은 키를 해제해 재시도를 허용한다
    await pool.query(
      `DELETE FROM idempotency_keys WHERE caller_id=$1 AND key=$2 AND lease_token=$3`, [
      callerId,
      key,
      leaseToken,
    ]);
    throw e;
  }
}

/** Stable UUID used by mutation routes so a stale idempotency lease resumes, not recreates. */
export function idempotencyEntityId(callerId: string, key: string, scope: string): string {
  const bytes = Buffer.from(createHash('sha256').update(`${scope}:${callerId}:${key}`).digest());
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
