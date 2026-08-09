import { ErrorCode } from '@chak/shared';

export class AppError extends Error {
  constructor(
    readonly code: keyof typeof ErrorCode,
    readonly httpStatus = 400,
    readonly detail: Record<string, unknown> = {},
    message?: string,
  ) {
    super(message ?? ErrorCode[code]);
    this.name = 'AppError';
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, detail: this.detail } };
  }
}

export const badRequest = (c: keyof typeof ErrorCode, d?: Record<string, unknown>) =>
  new AppError(c, 400, d);
export const notFound = () => new AppError('NOT_FOUND', 404);
export const forbidden = () => new AppError('FORBIDDEN', 403);
export const conflict = (c: keyof typeof ErrorCode, d?: Record<string, unknown>) =>
  new AppError(c, 409, d);

/**
 * 컨트랙트 커스텀 에러 → 사용자 문구 매핑 (spec §8.6).
 * revert reason을 그대로 노출하지 않고 정확한 안내 문구로 변환한다.
 */
export function mapContractError(name: string | undefined): keyof typeof ErrorCode {
  switch (name) {
    case 'InsufficientBudget':
      return 'SUBSIDY_EXHAUSTED';
    case 'InsufficientMerchantFunds':
      return 'MERCHANT_FUNDS_SHORT';
    case 'TransferNotAllowed':
      return 'POLICY_BLOCKED';
    case 'AccountFrozen':
      return 'ACCOUNT_FROZEN';
    case 'NotActiveMerchant':
      return 'MERCHANT_INACTIVE';
    case 'ERC20InsufficientBalance':
      return 'INSUFFICIENT_BALANCE';
    default:
      return 'INTERNAL';
  }
}

/** RefAlreadyUsed는 실패가 아니라 "이미 처리됨"이므로 성공으로 수렴시킨다. */
export function isAlreadyProcessed(name: string | undefined): boolean {
  return name === 'RefAlreadyUsed';
}
