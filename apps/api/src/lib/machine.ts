import type pg from 'pg';
import { q1, tx } from '../db/index.ts';
import { logger } from './logger.ts';
import { recordActivity } from '../realtime/activity.ts';

const TABLES = new Set(['charges', 'payments', 'redemptions', 'withdrawals', 'cancel_requests']);

const ENTITY_LABEL: Record<string, string> = {
  charges: '충전',
  payments: '결제',
  redemptions: '정산 상환',
  withdrawals: '가맹점 출금',
  cancel_requests: '결제 취소',
};

const STATUS_LABEL: Record<string, string> = {
  created: '생성됨',
  chain_submitted: '체인 제출됨',
  chain_confirmed: '체인 확정',
  shield_submitted: '은닉 예치 제출됨',
  completed: '완료',
  failed: '실패',
  pb_submitted: 'Privacy Boost 제출됨',
  preconfirmed: '사전 확정',
  unshield_submitted: '은닉 인출 제출됨',
  unshielded: '은닉 인출 완료',
  redeem_submitted: '상환 제출됨',
  submitted: '제출됨',
  pending_approval: '승인 대기',
  approved: '승인됨',
  executing: '실행 중',
  post_shield: '은닉 예치 후처리',
  rejected: '거절됨',
  expired: '만료됨',
};

function checkedTable(table: string): string {
  if (!TABLES.has(table)) throw new Error(`invalid state-machine table: ${table}`);
  return table;
}

/**
 * State-machine transition (spec §8.4).
 *
 * Every transition is optimistic locking: `UPDATE ... WHERE id=$1 AND status=$expected`.
 * rowCount === 0 means another worker already advanced it, so return quietly —
 * double execution is structurally impossible.
 */
export async function transition(
  table: string,
  id: string,
  from: string | string[],
  to: string,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  return tx((c) => transitionWithClient(c, table, id, from, to, extra));
}

/** Writes the status change and its append-only event atomically in the caller's transaction. */
export async function transitionWithClient(
  c: pg.PoolClient,
  table: string,
  id: string,
  from: string | string[],
  to: string,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  table = checkedTable(table);
  const froms = Array.isArray(from) ? from : [from];
  const cols = Object.keys(extra);
  const sets = cols.map((c, i) => `${c} = $${i + 4}`);
  const sql = `UPDATE ${table}
               SET status = $2, updated_at = now()${sets.length ? ', ' + sets.join(', ') : ''}
               WHERE id = $1 AND status = ANY($3)`;
  const changed = await c.query(sql, [id, to, froms, ...cols.map((key) => extra[key])]);

  if (changed.rowCount === 0) {
    logger.debug({ table, id, from: froms, to }, 'transition skipped (already advanced)');
    return false;
  }

  await c.query(
    `INSERT INTO state_events (entity_type, entity_id, from_status, to_status, meta)
     VALUES ($1,$2,$3,$4,$5)`,
    [table, id, froms.join('|'), to, JSON.stringify(extra)],
  );
  recordActivity(
    'database',
    `${ENTITY_LABEL[table] ?? table} 상태: ${froms.map((status) => STATUS_LABEL[status] ?? status).join(' · ')} → ${STATUS_LABEL[to] ?? to}`,
    {
      entity: table,
      entityId: id,
      from: froms.join(' | '),
      to,
      ...extra,
    },
    to === 'failed' ? 'error' : 'info',
  );
  return true;
}

export async function currentStatus(table: string, id: string): Promise<string | null> {
  const r = await q1<{ status: string }>(`SELECT status FROM ${checkedTable(table)} WHERE id=$1`, [
    id,
  ]);
  return r?.status ?? null;
}

/** Terminal failure — records failure_code. */
export async function fail(
  table: string,
  id: string,
  from: string | string[],
  code: string,
): Promise<boolean> {
  return transition(table, id, from, 'failed', { failure_code: code });
}
