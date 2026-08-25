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
 * Contract custom error → user-facing message (spec §8.6).
 * Raw revert reasons are never exposed.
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

/** RefAlreadyUsed means "already processed", not failure — converge to success. */
export function isAlreadyProcessed(name: string | undefined): boolean {
  return name === 'RefAlreadyUsed';
}
