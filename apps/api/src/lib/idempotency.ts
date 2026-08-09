import { createHash } from 'node:crypto';
import { pool } from '../db/index.ts';
import { AppError } from './errors.ts';

/**
 * 멱등성 (spec §8.3).
 *
 * 모든 변경 API가 idempotencyKey를 요구한다.
 *   신규        → in_flight 삽입 후 처리, 완료 시 done + 응답 저장
 *   done 재요청 → 저장된 응답을 그대로 반환
 *   in_flight   → 409 REQUEST_IN_FLIGHT
 *   해시 불일치 → 422 IDEMPOTENCY_KEY_REUSED
 */
export async function withIdempotency<T>(
  callerId: string,
  key: string,
  request: unknown,
  fn: () => Promise<T>,
): Promise<T> {
  const hash = createHash('sha256').update(JSON.stringify(request ?? {})).digest('hex');
  const c = await pool.connect();
  try {
    const ins = await c.query(
      `INSERT INTO idempotency_keys (caller_id, key, request_hash, status)
       VALUES ($1,$2,$3,'in_flight') ON CONFLICT (caller_id, key) DO NOTHING`,
      [callerId, key, hash],
    );

    if (ins.rowCount === 0) {
      const prev = await c.query<{ status: string; request_hash: string; response_json: unknown }>(
        `SELECT status, request_hash, response_json FROM idempotency_keys
         WHERE caller_id=$1 AND key=$2`,
        [callerId, key],
      );
      const row = prev.rows[0]!;
      if (row.request_hash !== hash) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422);
      }
      if (row.status === 'in_flight') {
        throw new AppError('REQUEST_IN_FLIGHT', 409);
      }
      return row.response_json as T;
    }
  } finally {
    c.release();
  }

  try {
    const out = await fn();
    await pool.query(
      `UPDATE idempotency_keys SET status='done', response_json=$3
       WHERE caller_id=$1 AND key=$2`,
      [callerId, key, JSON.stringify(out ?? null)],
    );
    return out;
  } catch (e) {
    // 실패한 요청은 키를 해제해 재시도를 허용한다
    await pool.query(`DELETE FROM idempotency_keys WHERE caller_id=$1 AND key=$2`, [
      callerId,
      key,
    ]);
    throw e;
  }
}
