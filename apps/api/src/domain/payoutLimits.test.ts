import { describe, it, expect } from 'vitest';
import { payoutLimits } from '@chak/shared';
import { payoutBlocked } from './settlement.ts';

/**
 * 소프트 홀드 산수 (spec §5.4).
 *
 * 여기서 지키려는 것은 하나다 — 출금하기가 상환과 출금을 잇달아 지나가도
 * 보류는 한 번만 물어야 한다.
 */
describe('payoutLimits', () => {
  it('보류가 없으면 가진 만큼 다 뺄 수 있다', () => {
    const l = payoutLimits(50_000n, 0n, 0n);
    expect(l.redeemable).toBe(50_000n);
    expect(l.payoutable).toBe(50_000n);
    expect(l.withdrawable).toBe(0n);
  });

  it('보류만큼 뺀 나머지가 출금하기 상한이다', () => {
    expect(payoutLimits(50_000n, 0n, 10_000n).payoutable).toBe(40_000n);
  });

  /**
   * 회귀 — 예전에는 상환과 출금이 같은 보류를 각각 물었다. 정산 지갑에 원화가
   * 없는 평소 상태(mkrw=0)에서 보류가 있으면 상환은 통과하고 출금이 막혀,
   * 바꾼 원화가 정산 지갑에 갇혔다.
   */
  it('출금하기의 두 다리를 지나도 보류를 두 번 물지 않는다', () => {
    const before = payoutLimits(50_000n, 0n, 10_000n);
    const amount = before.payoutable;
    expect(amount).toBe(40_000n);

    // 1) 상환 — 모자란 만큼 상품권을 원화로 바꾼다
    expect(before.redeemable).toBeGreaterThanOrEqual(amount);

    // 2) 출금 — 상환 직후 다시 잰 상한으로 전액이 나가야 한다
    const after = payoutLimits(50_000n - amount, amount, 10_000n);
    expect(after.withdrawable).toBe(amount);
  });

  it('앞선 출금이 끊겨 정산 지갑에 남은 원화도 다시 뺄 수 있다', () => {
    const l = payoutLimits(0n, 5_000n, 0n);
    expect(l.payoutable).toBe(5_000n);
    expect(l.withdrawable).toBe(5_000n);
    expect(l.redeemable).toBe(0n);
  });

  it('보류가 자금 전체보다 크면 아무것도 뺄 수 없다', () => {
    const l = payoutLimits(3_000n, 2_000n, 9_000n);
    expect(l.free).toBe(0n);
    expect(l.redeemable).toBe(0n);
    expect(l.withdrawable).toBe(0n);
    expect(l.payoutable).toBe(0n);
  });

  it('상한은 각 지갑이 실제로 가진 것을 넘지 않는다', () => {
    const l = payoutLimits(1_000n, 9_000n, 0n);
    expect(l.redeemable).toBe(1_000n);
    expect(l.withdrawable).toBe(9_000n);
    expect(l.payoutable).toBe(10_000n);
  });
});

/**
 * 막힌 이유를 이름 그대로 말하는가 (spec §5.4).
 *
 * 회귀 — 취소 보류와 잔액 부족이 같은 코드를 쓰고 있었다. 열려 있는 취소가 하나도
 * 없는 가맹점이 '취소 승인 대기 중인 금액이 있어 처리할 수 없습니다'를 받고 오지
 * 않을 승인을 기다렸다.
 */
describe('payoutBlocked', () => {
  const detail = { requested: '10000' };

  it('보류만 없었으면 됐을 금액이면 취소 대기라고 말한다', () => {
    // 상품권은 50,000 있는데 보류에 걸려 상한이 그 아래로 내려간 상황
    expect(payoutBlocked(50_000n, 10_000n, detail).code).toBe('AMOUNT_HELD_BY_PENDING_CANCEL');
  });

  it('보류가 없었어도 모자랐으면 잔액 부족이라고 말한다', () => {
    expect(payoutBlocked(3_000n, 10_000n, detail).code).toBe('INSUFFICIENT_BALANCE');
  });

  it('딱 맞아떨어지는 금액은 보류 쪽으로 센다', () => {
    expect(payoutBlocked(10_000n, 10_000n, detail).code).toBe('AMOUNT_HELD_BY_PENDING_CANCEL');
  });

  it('가진 것이 없으면 취소를 탓하지 않는다', () => {
    expect(payoutBlocked(0n, 1n, detail).code).toBe('INSUFFICIENT_BALANCE');
  });

  it('어느 쪽이든 막힌 값은 그대로 실어 보낸다', () => {
    expect(payoutBlocked(0n, 1n, { withdrawable: '0', softHold: '0' }).detail)
      .toEqual({ withdrawable: '0', softHold: '0' });
  });
});
