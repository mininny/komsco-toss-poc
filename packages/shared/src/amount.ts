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

/**
 * 가맹점 인출 상한 — 소프트 홀드를 자금 전체에 딱 한 번만 건다 (spec §5.4).
 *
 * 환불 재원은 상품권(은닉·공개 LCT)과 정산 지갑의 원화 중 아무 데서나 나오므로
 * (cancel.resolveBranch의 S1·S2·S3) 보류가 지켜야 할 것은 그 합이다.
 *
 * 상환·출금 가능액에서 같은 보류를 각각 빼면, 둘을 잇달아 지나가는 '출금하기'는
 * 보류를 두 번 문다 — 정산 지갑에 원화가 없는 평소 상태에서는 보류가 1원이라도
 * 있으면 상환만 끝나고 출금이 막혀 바꾼 원화가 정산 지갑에 갇혔다.
 *
 * 산수만 떼어 둔 것은 이 규칙이 한 번 틀렸기 때문이다.
 */
export function payoutLimits(totalLct: bigint, settlementKrw: bigint, hold: bigint) {
  const total = totalLct + settlementKrw;
  const free = total > hold ? total - hold : 0n;
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  return {
    /** 보류를 뺀 자유 자금 */
    free,
    /** 상환(상품권→원화). 자금이 밖으로 나가지 않으므로 상품권 잔액이 곧 벽이다 */
    redeemable: min(totalLct, free),
    /** 출금(정산 지갑→출금 지갑) */
    withdrawable: min(settlementKrw, free),
    /** 출금하기 = 상환 + 출금. 상품권이든 이미 바꿔 둔 원화든 가리지 않는다 */
    payoutable: free,
  };
}
