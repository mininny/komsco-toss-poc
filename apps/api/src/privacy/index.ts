import { MockPrivacyPort, type MockStore, type PbEntry, type PrivacyPort } from '@chak/privacy';
import type { Address } from '@chak/shared';
import { LocalCurrencyTokenAbi } from '@chak/shared';
import { pool, q, q1, exec, tx } from '../db/index.ts';
import { config } from '../config.ts';
import { lct } from '../chain/client.ts';
import { submit } from '../chain/txQueue.ts';

/**
 * Postgres 기반 은닉 기장 저장소.
 * 실제 PB 전환 시 이 구현은 PB 인덱서 조회로 대체된다.
 */
const store: MockStore = {
  async getBalance(owner) {
    const r = await q1<{ balance: string }>(
      `SELECT balance FROM shielded_balances WHERE owner=$1`,
      [owner.toLowerCase()],
    );
    return BigInt(r?.balance ?? '0');
  },

  async credit(owner, amount) {
    await exec(
      `INSERT INTO shielded_balances (owner, balance) VALUES ($1,$2)
       ON CONFLICT (owner) DO UPDATE SET balance = shielded_balances.balance + EXCLUDED.balance`,
      [owner.toLowerCase(), String(amount)],
    );
  },

  async debit(owner, amount) {
    // CHECK (balance >= 0) 이 잔액 부족을 DB 레벨에서 차단한다
    const n = await exec(
      `UPDATE shielded_balances SET balance = balance - $2
       WHERE owner=$1 AND balance >= $2`,
      [owner.toLowerCase(), String(amount)],
    );
    if (n === 0) throw new Error('insufficient shielded balance');
  },

  async transfer(from, to, amount) {
    await tx(async (c) => {
      const d = await c.query(
        `UPDATE shielded_balances SET balance = balance - $2
         WHERE owner=$1 AND balance >= $2`,
        [from.toLowerCase(), String(amount)],
      );
      if (d.rowCount === 0) throw new Error('insufficient shielded balance');
      await c.query(
        `INSERT INTO shielded_balances (owner, balance) VALUES ($1,$2)
         ON CONFLICT (owner) DO UPDATE SET balance = shielded_balances.balance + EXCLUDED.balance`,
        [to.toLowerCase(), String(amount)],
      );
    });
  },

  async record(e) {
    await exec(
      `INSERT INTO shielded_entries (ref, kind, from_addr, to_addr, amount, memo)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (ref) DO NOTHING`,
      [
        e.ref,
        e.kind,
        e.from?.toLowerCase() ?? null,
        e.to?.toLowerCase() ?? null,
        String(e.amount),
        e.memo ? JSON.stringify(e.memo) : null,
      ],
    );
  },

  async history(owner, limit) {
    const rows = await q(
      `SELECT * FROM shielded_entries
       WHERE from_addr=$1 OR to_addr=$1 ORDER BY id DESC LIMIT $2`,
      [owner.toLowerCase(), limit],
    );
    return rows.map(toEntry);
  },

  async all(range, target) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (target) {
      params.push(target.toLowerCase());
      where.push(`(from_addr=$${params.length} OR to_addr=$${params.length})`);
    }
    if (range?.from) {
      params.push(range.from);
      where.push(`created_at >= $${params.length}`);
    }
    if (range?.to) {
      params.push(range.to);
      where.push(`created_at <= $${params.length}`);
    }
    const rows = await q(
      `SELECT * FROM shielded_entries
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY id DESC LIMIT 500`,
      params,
    );
    return rows.map(toEntry);
  },

  async totalShielded() {
    const r = await q1<{ sum: string | null }>(
      `SELECT COALESCE(SUM(balance),0)::text AS sum FROM shielded_balances`,
    );
    return BigInt(r?.sum ?? '0');
  },
};

function toEntry(r: Record<string, any>): PbEntry {
  return {
    ref: r.ref,
    kind: r.kind,
    from: r.from_addr,
    to: r.to_addr,
    amount: BigInt(r.amount),
    at: r.created_at,
    memo: r.memo,
  };
}

/**
 * Mock 어댑터 배선.
 *
 * 풀 주소는 허용 목록 내 EOA(idx4)이며 백엔드가 키를 보유한다.
 *   shield   → lct.transferFrom(owner, POOL, amt)  — POOL 키로 제출 (owner의 permit 선행)
 *   unshield → lct.transfer(owner, amt)            — POOL 키로 제출
 * 두 경로 모두 LCT 전송 훅을 통과한다.
 */
export const privacy: PrivacyPort = new MockPrivacyPort({
  poolAddress: config.addr.privacyPool,

  async pullIntoPool(owner: Address, amount: bigint) {
    const r = await submit({
      relayer: 'pbRelayer',
      to: config.addr.lct,
      abi: LocalCurrencyTokenAbi,
      functionName: 'transferFrom',
      args: [owner, config.addr.privacyPool, amount],
      label: 'shield',
    });
    return r.hash;
  },

  async pushOutOfPool(to: Address, amount: bigint) {
    const r = await submit({
      relayer: 'pbRelayer',
      to: config.addr.lct,
      abi: LocalCurrencyTokenAbi,
      functionName: 'transfer',
      args: [to, amount],
      label: 'unshield',
    });
    return r.hash;
  },

  async poolLctBalance() {
    return (await lct.read.balanceOf([config.addr.privacyPool])) as bigint;
  },

  store,
  preconfirmMs: 150,
  completeMs: 1200,
});

export { pool };
