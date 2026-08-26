import type { Address } from '@chak/shared';
import type { PbEntry, PbRef, PbStatus, PbWatchHandle, PrivacyPort } from './port.ts';

/**
 * MockPrivacyPort — shielded bookkeeping.
 *
 * Reproduces the observability profile of real Privacy Boost:
 *
 *   shield    really moves LCT into the pool (transferFrom)  → public on chain
 *   send      DB bookkeeping only                            → nothing on chain (fully hidden)
 *   unshield  really moves LCT out of the pool (transfer)    → public on chain, clears the LCT hook
 *
 * So payments cannot be found in an explorer yet read as plaintext in the audit
 * view — the privacy demo stands without PB.
 *
 * Invariant I3: lct.balanceOf(POOL) == Σ(shielded balances)
 *
 * Switching to real PB replaces this file with PbPrivacyPort; domain code stays
 * as it is.
 */

export interface MockDeps {
  /** The pool address: an allowlisted EOA whose key the backend holds. */
  poolAddress: Address;
  /** Submits lct.transferFrom(owner, pool, amount) with the pool key */
  pullIntoPool(owner: Address, amount: bigint, operationId: string): Promise<string>;
  /** Submits lct.transfer(to, amount) with the pool key */
  pushOutOfPool(to: Address, amount: bigint, operationId: string): Promise<string>;
  /** Actual LCT balance of the pool address */
  poolLctBalance(): Promise<bigint>;
  store: MockStore;
  /** Simulated preconfirmed/completed delays (ms), matched to real PB latency. */
  preconfirmMs?: number;
  completeMs?: number;
}

/** Shielded balance and history store. The API injects a Postgres implementation. */
export interface MockStore {
  getBalance(owner: Address): Promise<bigint>;
  /** Applies the balance change and the history row atomically; replaying a ref is a no-op. */
  creditAndRecord(entry: Omit<PbEntry, 'at'>): Promise<void>;
  transferAndRecord(entry: Omit<PbEntry, 'at'>): Promise<void>;
  /** Runs the durable chain effect while holding the owner row lock, then commits debit and history together. */
  unshieldAndRecord(entry: Omit<PbEntry, 'at'>, effect: () => Promise<void>): Promise<void>;
  history(owner: Address, limit: number): Promise<PbEntry[]>;
  all(range?: { from?: Date; to?: Date }, target?: Address | null): Promise<PbEntry[]>;
  totalShielded(): Promise<bigint>;
}

export class MockPrivacyPort implements PrivacyPort {
  readonly kind = 'mock' as const;

  constructor(private readonly deps: MockDeps) {}

  private ref(kind: string, operationId: string): PbRef {
    if (!operationId) throw new Error(`privacy ${kind} requires an operationId`);
    return `mock:${kind}:${operationId}`;
  }

  async registerAccount(_govWallet: Address): Promise<void> {
    // The pool key derives from the gov wallet key, so the mock needs no registration.
  }

  /** Deposit — public on chain. Real LCT moves from the owner's wallet into the pool. */
  async shield(owner: Address, amount: bigint, operationId: string): Promise<PbRef> {
    const ref = this.ref('shield', operationId);
    await this.deps.pullIntoPool(owner, amount, `privacy:${ref}`);
    await this.deps.store.creditAndRecord({ ref, kind: 'shield', from: owner, to: null, amount });
    return ref;
  }

  /**
   * Shielded transfer — no on-chain transaction.
   * The LCT stays at the pool address; only internal attribution changes.
   */
  async send(
    from: Address,
    to: Address,
    amount: bigint,
    memo?: Record<string, string>,
    operationId?: string,
  ): Promise<PbRef> {
    const ref = this.ref('send', operationId ?? memo?.paymentId ?? memo?.cancelRef ?? '');
    await this.deps.store.transferAndRecord({
      ref,
      kind: 'send',
      from,
      to,
      amount,
      memo: memo ?? null,
    });
    return ref;
  }

  /** Withdrawal — public on chain. Real LCT moves from the pool to the owner's wallet, clearing the hook. */
  async unshield(owner: Address, amount: bigint, operationId: string): Promise<PbRef> {
    const ref = this.ref('unshield', operationId);
    await this.deps.store.unshieldAndRecord(
      { ref, kind: 'unshield', from: null, to: owner, amount },
      async () => {
        await this.deps.pushOutOfPool(owner, amount, `privacy:${ref}`);
      },
    );
    return ref;
  }

  balanceOf(owner: Address): Promise<bigint> {
    return this.deps.store.getBalance(owner);
  }

  history(owner: Address, limit = 50): Promise<PbEntry[]> {
    return this.deps.store.history(owner, limit);
  }

  /**
   * Simulated latency. In real PB, relay acceptance is preconfirmed and block
   * finality is completed; the mock reproduces both stages with timers.
   */
  watch(_ref: PbRef, cb: (status: PbStatus, detail?: unknown) => void): PbWatchHandle {
    const pre = setTimeout(() => cb('preconfirmed'), this.deps.preconfirmMs ?? 150);
    const done = setTimeout(() => cb('completed'), this.deps.completeMs ?? 1200);
    return {
      unsubscribe() {
        clearTimeout(pre);
        clearTimeout(done);
      },
    };
  }

  /**
   * Audit view. Real PB decrypts with a viewing key; the mock reads the ledger
   * directly. The caller (admin route) writes the access log (audit_reads).
   */
  async auditDecrypt(
    _auditor: Address,
    target: Address | null,
    range?: { from?: Date; to?: Date },
  ): Promise<PbEntry[]> {
    return this.deps.store.all(range, target);
  }

  /**
   * Nothing to reconcile: the mock ledger has no pool transactions, so no operation
   * is ever left waiting on a transaction hash from somewhere else.
   */
  async reconcilePending(): Promise<number> {
    return 0;
  }

  poolHoldings(): Promise<bigint> {
    return this.deps.poolLctBalance();
  }

  totalShielded(): Promise<bigint> {
    return this.deps.store.totalShielded();
  }
}
