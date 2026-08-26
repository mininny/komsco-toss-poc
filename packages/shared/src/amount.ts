/**
 * Amount utilities.
 *
 * mKRW and LCT both use decimals = 0, so every amount is an integer number of
 * won and scaling or float error cannot arise. This file only formats.
 */

/** 1,234,567 원 */
export function formatKrw(v: bigint | number | string): string {
  return `${BigInt(v).toLocaleString('ko-KR')}원`;
}

/** 1,234,567 (no unit) */
export function formatNumber(v: bigint | number | string): string {
  return BigInt(v).toLocaleString('ko-KR');
}

/** Discount rate in bps → "10%" */
export function formatBps(bps: number): string {
  return `${bps / 100}%`;
}

/**
 * Splits a charge. Must follow the same rule as the contract's previewCharge:
 * the subsidy rounds down and the payer's share absorbs the remainder.
 */
export function splitCharge(gross: bigint, discountRateBps: number) {
  const subsidyAmount = (gross * BigInt(discountRateBps)) / 10_000n;
  const payerAmount = gross - subsidyAmount;
  return { payerAmount, subsidyAmount };
}

/** String or number to a positive integer bigint, safely */
export function toPositiveAmount(v: unknown): bigint {
  const n = BigInt(v as string | number | bigint);
  if (n <= 0n) throw new Error('amount must be positive');
  return n;
}

/**
 * Merchant payout ceilings — the soft hold is charged once, against the whole
 * balance (spec §5.4).
 *
 * A refund may be sourced from vouchers (shielded or public LCT) or from won in
 * the settlement wallet (S1/S2/S3 in cancel.resolveBranch), so what the hold
 * must guard is their sum.
 *
 * Subtracting the same hold from redeemable and withdrawable separately makes
 * "payout", which runs both in sequence, pay it twice: with the settlement
 * wallet empty of won — the normal state — a hold of even 1 won let redemption
 * finish while withdrawal was blocked, stranding the converted won there.
 *
 * The arithmetic sits apart because this rule was once wrong.
 */
/**
 * Splits a payout between the two ways won reach 출금 지갑.
 *
 * A 'payout' redemption converts vouchers and delivers straight to 출금 지갑; a
 * withdrawal only carries won an older payout left behind in 가맹점 지갑. Settled
 * won are spent first — they are already converted, so using them costs one
 * transfer instead of a pool hop, an unshield and a burn.
 *
 * The two parts are disjoint and sum to the request, which is what lets the sales
 * screen add both rows without counting the same money twice.
 */
export function splitPayout(amount: bigint, settlementKrw: bigint) {
  const fromSettlement = amount < settlementKrw ? amount : settlementKrw;
  return { fromSettlement, shortfall: amount - fromSettlement };
}

export function payoutLimits(totalLct: bigint, settlementKrw: bigint, hold: bigint) {
  const total = totalLct + settlementKrw;
  const free = total > hold ? total - hold : 0n;
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  return {
    /** Funds left after the hold */
    free,
    /** Redeem (voucher → won). Nothing leaves, so the voucher balance is the wall */
    redeemable: min(totalLct, free),
    /** Withdraw (settlement wallet → payout wallet) */
    withdrawable: min(settlementKrw, free),
    /** Payout = redeem + withdraw; vouchers or already-converted won, no distinction */
    payoutable: free,
  };
}
