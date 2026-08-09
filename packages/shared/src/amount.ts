/**
 * 금액 유틸.
 *
 * mKRW / LCT 모두 decimals = 0 이므로 모든 금액은 정수 "원" 단위다.
 * 스케일링·부동소수 오차가 구조적으로 발생하지 않는다.
 * 여기서는 표시 포맷만 담당한다.
 */

/** 1,234,567 원 */
export function formatKrw(v: bigint | number | string): string {
  return `${BigInt(v).toLocaleString('ko-KR')}원`;
}

/** 1,234,567 (단위 없음) */
export function formatNumber(v: bigint | number | string): string {
  return BigInt(v).toLocaleString('ko-KR');
}

/** 할인율 bps → "10%" */
export function formatBps(bps: number): string {
  return `${bps / 100}%`;
}

/**
 * 충전 금액 분해. 컨트랙트의 previewCharge와 동일한 규칙이어야 한다:
 * 보조금은 내림, 사용자 부담액이 나머지를 흡수한다.
 */
export function splitCharge(gross: bigint, discountRateBps: number) {
  const subsidyAmount = (gross * BigInt(discountRateBps)) / 10_000n;
  const payerAmount = gross - subsidyAmount;
  return { payerAmount, subsidyAmount };
}

/** 문자열/숫자를 안전하게 양의 정수 bigint로 */
export function toPositiveAmount(v: unknown): bigint {
  const n = BigInt(v as string | number | bigint);
  if (n <= 0n) throw new Error('amount must be positive');
  return n;
}
