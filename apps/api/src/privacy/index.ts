import {
  MockPrivacyPort,
  type MockStore,
  type PbEntry,
  type PbRef,
  type PbStatus,
  type PbWatchHandle,
  type PrivacyPort,
} from '@chak/privacy';
import type { Address } from '@chak/shared';
import { LocalCurrencyTokenAbi } from '@chak/shared';
import { pool, q, q1, tx } from '../db/index.ts';
import { config } from '../config.ts';
import { kycRegistry, lct, merchantRegistry } from '../chain/client.ts';
import { submit } from '../chain/txQueue.ts';
import { AppError } from '../lib/errors.ts';
import { PbPrivacyPort, initializePb, PbPending, type PbHealth } from './pb.ts';

export { PbPending };

/**
 * Is `to` the payout wallet of the very actor whose settlement wallet is `from`?
 *
 * The gov/personal pairing lives only in the wallets table — nothing on chain ties
 * a merchant's two addresses together, which is the point. So the check is a join,
 * and it is deliberately narrow: same actor, gov on the left, personal on the right.
 */
async function ownPayoutWallet(from: Address, to: Address): Promise<boolean> {
  const row = await q1<{ ok: boolean }>(
    `SELECT true AS ok
       FROM wallets g
       JOIN wallets p ON p.actor_id = g.actor_id
      WHERE g.kind='gov'      AND lower(g.address)=lower($1)
        AND p.kind='personal' AND lower(p.address)=lower($2)`,
    [from, to],
  );
  return row?.ok === true;
}

/**
 * Postgres-backed shielded ledger store.
 * Switching to real PB replaces this with PB indexer queries.
 */
const store: MockStore = {
  async getBalance(owner) {
    const r = await q1<{ balance: string }>(
      `SELECT balance FROM shielded_balances WHERE owner=$1`,
      [owner.toLowerCase()],
    );
    return BigInt(r?.balance ?? '0');
  },

  async creditAndRecord(e) {
    await tx(async (c) => {
      const recorded = await c.query(
        `INSERT INTO shielded_entries (ref, kind, from_addr, to_addr, amount, memo)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (ref) DO NOTHING RETURNING id`,
        [
          e.ref,
          e.kind,
          e.from?.toLowerCase() ?? null,
          e.to?.toLowerCase() ?? null,
          String(e.amount),
          e.memo ? JSON.stringify(e.memo) : null,
        ],
      );
      if (recorded.rowCount === 0) return;
      await c.query(
        `INSERT INTO shielded_balances (owner, balance) VALUES ($1,$2)
         ON CONFLICT (owner) DO UPDATE SET balance=shielded_balances.balance+EXCLUDED.balance`,
        [e.from!.toLowerCase(), String(e.amount)],
      );
    });
  },

  async transferAndRecord(e) {
    await tx(async (c) => {
      const recorded = await c.query(
        `INSERT INTO shielded_entries (ref, kind, from_addr, to_addr, amount, memo)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (ref) DO NOTHING RETURNING id`,
        [
          e.ref,
          e.kind,
          e.from?.toLowerCase() ?? null,
          e.to?.toLowerCase() ?? null,
          String(e.amount),
          e.memo ? JSON.stringify(e.memo) : null,
        ],
      );
      if (recorded.rowCount === 0) return;
      const d = await c.query(
        `UPDATE shielded_balances SET balance = balance - $2
         WHERE owner=$1 AND balance >= $2`,
        [e.from!.toLowerCase(), String(e.amount)],
      );
      if (d.rowCount === 0) throw new Error('insufficient shielded balance');
      await c.query(
        `INSERT INTO shielded_balances (owner, balance) VALUES ($1,$2)
         ON CONFLICT (owner) DO UPDATE SET balance = shielded_balances.balance + EXCLUDED.balance`,
        [e.to!.toLowerCase(), String(e.amount)],
      );
    });
  },

  async unshieldAndRecord(e, effect) {
    await tx(async (c) => {
      const already = await c.query(`SELECT 1 FROM shielded_entries WHERE ref=$1`, [e.ref]);
      if (already.rowCount) return;
      const balance = await c.query<{ balance: string }>(
        `SELECT balance FROM shielded_balances WHERE owner=$1 FOR UPDATE`,
        [e.to!.toLowerCase()],
      );
      if (!balance.rows[0] || BigInt(balance.rows[0].balance) < e.amount) {
        throw new Error('insufficient shielded balance');
      }
      // txQueue persists the raw tx first, so this DB transaction is replayable if it drops.
      await effect();
      await c.query(`UPDATE shielded_balances SET balance=balance-$2 WHERE owner=$1`, [
        e.to!.toLowerCase(),
        String(e.amount),
      ]);
      await c.query(
        `INSERT INTO shielded_entries (ref, kind, from_addr, to_addr, amount, memo)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          e.ref,
          e.kind,
          e.from?.toLowerCase() ?? null,
          e.to?.toLowerCase() ?? null,
          String(e.amount),
          e.memo ? JSON.stringify(e.memo) : null,
        ],
      );
    });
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
 * Mock adapter wiring.
 *
 * The pool address is an allowlisted EOA (idx4) whose key the backend holds.
 *   shield   → lct.transferFrom(owner, POOL, amt)  — submitted with the POOL key (owner permit first)
 *   unshield → lct.transfer(owner, amt)            — submitted with the POOL key
 * Both paths go through the LCT transfer hook.
 */
const mockPrivacy = new MockPrivacyPort({
  poolAddress: config.addr.privacyPool,

  async pullIntoPool(owner: Address, amount: bigint, operationKey: string) {
    const r = await submit({
      operationKey,
      relayer: 'pbRelayer',
      to: config.addr.lct,
      abi: LocalCurrencyTokenAbi,
      functionName: 'transferFrom',
      args: [owner, config.addr.privacyPool, amount],
      label: 'shield',
    });
    return r.hash;
  },

  async pushOutOfPool(to: Address, amount: bigint, operationKey: string) {
    const r = await submit({
      operationKey,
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

/**
 * Private ledger transfers do not invoke ERC-20 `_update`, so the exact same
 * policy must be checked at this boundary immediately before every hidden send.
 */
class PolicyPrivacyPort implements PrivacyPort {
  readonly kind: 'mock' | 'pb';

  constructor(private readonly inner: PrivacyPort) {
    this.kind = inner.kind;
  }

  registerAccount(owner: Address) {
    return this.inner.registerAccount(owner);
  }

  shield(owner: Address, amount: bigint, operationId: string) {
    return this.inner.shield(owner, amount, operationId);
  }

  async send(
    from: Address,
    to: Address,
    amount: bigint,
    memo?: Record<string, string>,
    operationId?: string,
  ): Promise<PbRef> {
    const [paused, fromFrozen, toFrozen, fromKyc, toKyc, fromMerchant, toMerchant] =
      await Promise.all([
        lct.read.paused() as Promise<boolean>,
        lct.read.frozen([from]) as Promise<boolean>,
        lct.read.frozen([to]) as Promise<boolean>,
        kycRegistry.read.isValid([from]) as Promise<boolean>,
        kycRegistry.read.isValid([to]) as Promise<boolean>,
        merchantRegistry.read.isActive([from]) as Promise<boolean>,
        merchantRegistry.read.isActive([to]) as Promise<boolean>,
      ]);
    if (paused) throw new AppError('POLICY_BLOCKED', 409);
    if (fromFrozen || toFrozen) throw new AppError('ACCOUNT_FROZEN', 409);
    const paymentDirection = fromKyc && toMerchant;
    const cancellationDirection = fromMerchant && toKyc;
    // A payout moves the merchant's own sale to its own payout wallet inside the
    // pool (domain/settlement.ts). Both sides are registered merchants, so the two
    // directions above do not cover it — and it must not be waved through on that
    // basis alone, or merchant→merchant becomes a channel for moving value between
    // different businesses with nothing on chain to show for it. The pair has to
    // belong to one actor, which only the wallets table can say.
    const payoutDirection = fromMerchant && toMerchant && (await ownPayoutWallet(from, to));
    if (!paymentDirection && !cancellationDirection && !payoutDirection) {
      throw new AppError('POLICY_BLOCKED', 409);
    }
    return this.inner.send(from, to, amount, memo, operationId);
  }

  unshield(owner: Address, amount: bigint, operationId: string) {
    return this.inner.unshield(owner, amount, operationId);
  }

  balanceOf(owner: Address) {
    return this.inner.balanceOf(owner);
  }

  history(owner: Address, limit?: number) {
    return this.inner.history(owner, limit);
  }

  watch(ref: PbRef, cb: (status: PbStatus, detail?: unknown) => void): PbWatchHandle {
    return this.inner.watch(ref, cb);
  }

  auditDecrypt(auditor: Address, target: Address | null, range?: { from?: Date; to?: Date }) {
    return this.inner.auditDecrypt(auditor, target, range);
  }

  reconcilePending(limit?: number) {
    return this.inner.reconcilePending(limit);
  }

  poolHoldings() {
    return this.inner.poolHoldings();
  }

  totalShielded() {
    return this.inner.totalShielded();
  }
}

const configuredPrivacy: PrivacyPort =
  config.app.privacyAdapter === 'pb' ? new PbPrivacyPort() : mockPrivacy;

export const privacy: PrivacyPort = new PolicyPrivacyPort(configuredPrivacy);

let health: PbHealth | { adapter: 'mock'; ready: true } = { adapter: 'mock', ready: true };

export async function initializePrivacy() {
  health =
    config.app.privacyAdapter === 'pb' ? await initializePb() : { adapter: 'mock', ready: true };
  return health;
}

export function privacyHealth() {
  return health;
}

export { pool };
