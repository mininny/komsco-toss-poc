import { exec, q1 } from '../db/index.ts';
import { logger } from './logger.ts';

/**
 * 상태머신 전이 (spec §8.4).
 *
 * 전이는 전부 `UPDATE ... WHERE id=$1 AND status=$expected` 형태의 낙관적 잠금이다.
 * rowCount === 0 이면 다른 워커가 이미 진행했다는 뜻이므로 조용히 종료한다 —
 * 이중 실행이 구조적으로 불가능하다.
 */
export async function transition(
  table: string,
  id: string,
  from: string | string[],
  to: string,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  const froms = Array.isArray(from) ? from : [from];
  const cols = Object.keys(extra);
  const sets = cols.map((c, i) => `${c} = $${i + 4}`);
  const sql = `UPDATE ${table}
               SET status = $2, updated_at = now()${sets.length ? ', ' + sets.join(', ') : ''}
               WHERE id = $1 AND status = ANY($3)`;
  const n = await exec(sql, [id, to, froms, ...cols.map((c) => extra[c])]);

  if (n === 0) {
    logger.debug({ table, id, from: froms, to }, 'transition skipped (already advanced)');
    return false;
  }

  await exec(
    `INSERT INTO state_events (entity_type, entity_id, from_status, to_status, meta)
     VALUES ($1,$2,$3,$4,$5)`,
    [table, id, froms.join('|'), to, JSON.stringify(extra)],
  );
  return true;
}

export async function currentStatus(table: string, id: string): Promise<string | null> {
  const r = await q1<{ status: string }>(`SELECT status FROM ${table} WHERE id=$1`, [id]);
  return r?.status ?? null;
}

/** 실패 종결 — failure_code를 남긴다 */
export async function fail(
  table: string,
  id: string,
  from: string | string[],
  code: string,
): Promise<boolean> {
  return transition(table, id, from, 'failed', { failure_code: code });
}
