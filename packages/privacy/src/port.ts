import type { Address } from '@chak/shared';

/**
 * Privacy Boost integration boundary (spec §7.2, D8).
 *
 * ┌───────────────────────────────────────────────────────────────────┐
 * │  PB implementation details must not leak past this interface.     │
 * │  Attaching a real PB server changes only the adapter; domain      │
 * │  services, routes, and the frontend are untouched.                │
 * └───────────────────────────────────────────────────────────────────┘
 *
 * Five touchpoints:
 *   shield    (deposit)   charge step 2       — deposit fact and amount public
 *   send      (shielded)  payment / S1 cancel — fully hidden
 *   unshield  (withdraw)  settlement step 1, S2 cancel prep
 *                                             — withdrawal fact and amount public, clears the LCT hook
 *   balanceOf / history                       — owner and auditor only
 *   audit                 audit view          — registered auditors only
 */

export type PbRef = string;

export interface PbEntry {
  ref: PbRef;
  kind: 'shield' | 'send' | 'unshield';
  from: Address | null;
  to: Address | null;
  amount: bigint;
  at: Date;
  /** Back-reference to a domain entity such as a payment or cancel (used by the audit view) */
  memo?: Record<string, string> | null;
  /**
   * Whose ledger this record was read from.
   *
   * A PB audit response is a per-account view. One transfer shows up in the
   * sender's ledger as several spent-note rows and in the recipient's as a
   * single row for the amount actually moved; without the side, the two cannot
   * be told apart (the domain's auditFold relies on this).
   */
  viewer?: Address | null;
}

export type PbStatus = 'preconfirmed' | 'completed' | 'failed';

export interface PbWatchHandle {
  unsubscribe(): void;
}

export interface PrivacyPort {
  readonly kind: 'mock' | 'pb';

  /** Create the pool account. The pool key derives from the gov wallet EOA key, so it needs no separate handling. */
  registerAccount(govWallet: Address): Promise<void>;

  /** Deposit — public transaction */
  shield(owner: Address, amount: bigint, operationId: string): Promise<PbRef>;

  /** Shielded transfer — invisible to outside observers */
  send(
    from: Address,
    to: Address,
    amount: bigint,
    memo?: Record<string, string>,
    operationId?: string,
  ): Promise<PbRef>;

  /** Withdrawal — public transaction; must clear the LCT transfer hook */
  unshield(owner: Address, amount: bigint, operationId: string): Promise<PbRef>;

  /** Shielded balance */
  balanceOf(owner: Address): Promise<bigint>;

  history(owner: Address, limit?: number): Promise<PbEntry[]>;

  /**
   * Delivers both stages, preconfirmed → completed, through the callback.
   * Targets: preconfirmed under 1s, completed in 3-4s.
   */
  watch(ref: PbRef, cb: (status: PbStatus, detail?: unknown) => void): PbWatchHandle;

  /** Audit view — registered auditors only. Every read is logged. */
  auditDecrypt(
    auditor: Address,
    target: Address | null,
    range?: { from?: Date; to?: Date },
  ): Promise<PbEntry[]>;

  /**
   * Re-ask the provider about operations that finished without leaving a
   * transaction hash, and record any that now have one. Returns how many gained one.
   *
   * A shielded transfer is answered at preconfirmed, but the pool transaction's hash
   * only comes with the completed status — so a flow that stops at preconfirmed
   * leaves a hole the audit view cannot fill. Driven by the recovery sweep rather
   * than by any request, and safe to call repeatedly: it is a read plus an
   * idempotent write of what the provider reports.
   */
  reconcilePending(limit?: number): Promise<number>;

  /** For the I3 check: total LCT the pool actually holds */
  poolHoldings(): Promise<bigint>;

  /** For the I3 check: sum of shielded balances */
  totalShielded(): Promise<bigint>;
}
