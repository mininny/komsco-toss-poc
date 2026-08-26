import { describe, it, expect } from 'vitest';
import { payoutLimits, splitPayout } from '@chak/shared';
import { payoutBlocked } from './settlement.ts';

/**
 * Soft-hold arithmetic (spec §5.4). One guarantee: a payout running redemption and
 * withdrawal back to back must charge the hold only once.
 */
describe('payoutLimits', () => {
  it('withdraws everything held when nothing is on hold', () => {
    const l = payoutLimits(50_000n, 0n, 0n);
    expect(l.redeemable).toBe(50_000n);
    expect(l.payoutable).toBe(50_000n);
    expect(l.withdrawable).toBe(0n);
  });

  it('the payout ceiling is what is left after the hold', () => {
    expect(payoutLimits(50_000n, 0n, 10_000n).payoutable).toBe(40_000n);
  });

  /**
   * Regression — redemption and withdrawal each charged the same hold. With the usual
   * empty settlement wallet (mkrw=0) and a hold in place, redemption passed and
   * withdrawal blocked, stranding the converted KRW there.
   */
  it('does not charge the hold twice across the two payout legs', () => {
    const before = payoutLimits(50_000n, 0n, 10_000n);
    const amount = before.payoutable;
    expect(amount).toBe(40_000n);

    // 1) Redeem — convert enough LCT to KRW to cover the shortfall
    expect(before.redeemable).toBeGreaterThanOrEqual(amount);

    // 2) Withdraw — limits re-measured right after must let the full amount out
    const after = payoutLimits(50_000n - amount, amount, 10_000n);
    expect(after.withdrawable).toBe(amount);
  });

  it('can still withdraw KRW stranded in the settlement wallet by an interrupted payout', () => {
    const l = payoutLimits(0n, 5_000n, 0n);
    expect(l.payoutable).toBe(5_000n);
    expect(l.withdrawable).toBe(5_000n);
    expect(l.redeemable).toBe(0n);
  });

  it('allows nothing when the hold exceeds the total funds', () => {
    const l = payoutLimits(3_000n, 2_000n, 9_000n);
    expect(l.free).toBe(0n);
    expect(l.redeemable).toBe(0n);
    expect(l.withdrawable).toBe(0n);
    expect(l.payoutable).toBe(0n);
  });

  it('never exceeds what each wallet actually holds', () => {
    const l = payoutLimits(1_000n, 9_000n, 0n);
    expect(l.redeemable).toBe(1_000n);
    expect(l.withdrawable).toBe(9_000n);
    expect(l.payoutable).toBe(10_000n);
  });
});

/**
 * Does the block report its real reason (spec §5.4)?
 *
 * Regression — cancel-hold and insufficient balance shared one code, so a merchant
 * with no open cancels was told to wait for an approval that would never come.
 */
describe('payoutBlocked', () => {
  const detail = { requested: '10000' };

  it('reports a pending cancel when the hold alone was the obstacle', () => {
    // 50,000 in LCT, but the hold pushes the ceiling below the request
    expect(payoutBlocked(50_000n, 10_000n, detail).code).toBe('AMOUNT_HELD_BY_PENDING_CANCEL');
  });

  it('reports insufficient balance when it would fall short regardless of the hold', () => {
    expect(payoutBlocked(3_000n, 10_000n, detail).code).toBe('INSUFFICIENT_BALANCE');
  });

  it('attributes an exactly-matching amount to the hold', () => {
    expect(payoutBlocked(10_000n, 10_000n, detail).code).toBe('AMOUNT_HELD_BY_PENDING_CANCEL');
  });

  it('does not blame the cancel when there are no funds at all', () => {
    expect(payoutBlocked(0n, 1n, detail).code).toBe('INSUFFICIENT_BALANCE');
  });

  it('passes the blocking amount through either way', () => {
    expect(payoutBlocked(0n, 1n, { withdrawable: '0', softHold: '0' }).detail).toEqual({
      withdrawable: '0',
      softHold: '0',
    });
  });
});

describe('splitPayout', () => {
  it('takes everything from vouchers when the settlement wallet is empty', () => {
    expect(splitPayout(50_000n, 0n)).toEqual({ fromSettlement: 0n, shortfall: 50_000n });
  });

  it('spends settled won first — they are already converted', () => {
    expect(splitPayout(50_000n, 20_000n)).toEqual({
      fromSettlement: 20_000n,
      shortfall: 30_000n,
    });
  });

  it('needs no redemption when settled won already cover it', () => {
    expect(splitPayout(20_000n, 50_000n)).toEqual({ fromSettlement: 20_000n, shortfall: 0n });
  });

  it('never draws more from the settlement wallet than was asked for', () => {
    const { fromSettlement } = splitPayout(1n, 10n ** 18n);
    expect(fromSettlement).toBe(1n);
  });

  // This is the property the sales screen leans on: it adds a redemption row and
  // a withdrawal row together, which is only safe while the two are disjoint.
  it('splits into disjoint parts that sum to the request', () => {
    for (const [amount, settled] of [
      [0n, 0n],
      [1n, 0n],
      [50_000n, 20_000n],
      [20_000n, 50_000n],
      [7n, 7n],
    ] as const) {
      const { fromSettlement, shortfall } = splitPayout(amount, settled);
      expect(fromSettlement + shortfall).toBe(amount);
      expect(fromSettlement).toBeLessThanOrEqual(settled);
    }
  });
});
