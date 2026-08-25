import { z } from 'zod';

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

// ─── Roles / personas ───────────────────────────────────────────────

export const ActorRole = z.enum(['user', 'merchant', 'admin']);
export type ActorRole = z.infer<typeof ActorRole>;

export interface Actor {
  id: string;
  role: ActorRole;
  displayName: string;
  regionCode: number | null;
  businessCode: number | null;
  status: string;
  personalWallet?: Address;
  govWallet?: Address;
}

// ─── State machines (spec §8.4) ─────────────────────────────────────

export const ChargeStatus = [
  'created',
  'chain_submitted',
  'chain_confirmed',
  'shield_submitted',
  'completed',
  'failed',
] as const;
export type ChargeStatus = (typeof ChargeStatus)[number];

export const PaymentStatus = [
  'created',
  'pb_submitted',
  'preconfirmed',
  'completed',
  'failed',
] as const;
export type PaymentStatus = (typeof PaymentStatus)[number];

export const RedemptionStatus = [
  'created',
  'unshield_submitted',
  'unshielded',
  'redeem_submitted',
  'completed',
  'failed',
] as const;
export type RedemptionStatus = (typeof RedemptionStatus)[number];

export const WithdrawalStatus = ['created', 'submitted', 'completed', 'failed'] as const;
export type WithdrawalStatus = (typeof WithdrawalStatus)[number];

export const CancelStatus = [
  'pending_approval',
  'approved',
  'executing',
  'post_shield',
  'completed',
  'rejected',
  'expired',
  'failed',
] as const;
export type CancelStatus = (typeof CancelStatus)[number];

/** Cancel branch — the four states of where the funds sit (spec §5.1, D3) */
export const CancelBranch = ['S1', 'S2', 'S3', 'S4'] as const;
export type CancelBranch = (typeof CancelBranch)[number];

export const TERMINAL: Record<string, readonly string[]> = {
  charges: ['completed', 'failed'],
  payments: ['completed', 'failed'],
  redemptions: ['completed', 'failed'],
  withdrawals: ['completed', 'failed'],
  cancel_requests: ['completed', 'rejected', 'expired', 'failed'],
};

// ─── Error codes (spec §8.6) ────────────────────────────────────────

export const ErrorCode = {
  SUBSIDY_EXHAUSTED: '금일 판매가 마감되었습니다',
  MERCHANT_FUNDS_SHORT: '가맹점 정산 잔액이 부족합니다. 가맹점과 직접 협의해 주십시오',
  POLICY_BLOCKED: '정책상 허용되지 않는 거래입니다',
  ACCOUNT_FROZEN: '계정이 일시 정지되었습니다',
  MERCHANT_INACTIVE: '가맹점 상태를 확인해 주십시오',
  FUNDS_UNAVAILABLE: '가맹점이 이미 출금하여 취소할 수 없습니다. 가맹점과 직접 협의해 주십시오',
  INSUFFICIENT_BALANCE: '잔액이 부족합니다',
  QR_INVALID: '유효하지 않은 QR입니다',
  QR_EXPIRED: 'QR이 만료되었습니다',
  QR_ALREADY_USED: '이미 사용된 QR입니다',
  REQUEST_IN_FLIGHT: '동일한 요청이 처리 중입니다',
  IDEMPOTENCY_KEY_REUSED: '멱등성 키가 다른 요청에 재사용되었습니다',
  AMOUNT_HELD_BY_PENDING_CANCEL: '취소 승인 대기 중인 금액이 있어 처리할 수 없습니다',
  CANCEL_AMOUNT_EXCEEDS: '취소 가능 금액을 초과했습니다',
  PAYMENT_NOT_CANCELLABLE: '아직 확정되지 않은 결제는 취소할 수 없습니다',
  INVALID_NAME: '이름을 입력해 주십시오',
  DEMO_ACTOR_LIMIT: '데모 계정 수가 한도에 도달했습니다. 초기화 후 다시 시도해 주십시오',
  PROVISIONING: '계정을 준비하는 중입니다. 잠시 후 다시 시도해 주십시오',
  NOT_FOUND: '대상을 찾을 수 없습니다',
  FORBIDDEN: '권한이 없습니다',
  INTERNAL: '일시적인 오류가 발생했습니다',
  INVALID_ID: '잘못된 식별자입니다',
  INVALID_ADDRESS: '지갑 주소 형식이 올바르지 않습니다',
  /**
   * Not yet confirmed is not failure.
   *
   * Privacy-pool work is persisted first and then awaits confirmation, so a 500
   * here reads to the client as "it failed, build it again". This code says
   * instead that a retry with the same idempotency key converges on the same
   * result.
   */
  PROCESSING: '처리 중입니다. 잠시 후 다시 확인해 주십시오',

  // Demo access control (§접근 통제)
  AUTH_REQUIRED: '데모 계정으로 로그인해 주십시오',
  AUTH_INVALID: '아이디 또는 비밀번호가 올바르지 않습니다',
  USERNAME_TAKEN: '이미 사용 중인 아이디입니다',
  INVALID_CREDENTIALS_FORMAT: '아이디·비밀번호 형식을 확인해 주십시오',
  TOO_MANY_ATTEMPTS: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도해 주십시오',
} as const;
export type ErrorCode = keyof typeof ErrorCode;

// ─── QR (spec §11) ──────────────────────────────────────────────────

export const QrPayload = z.object({
  v: z.literal(1),
  merchantId: z.string(),
  amount: z.number().int().positive().optional(), // absent = static QR
  nonce: z.string().optional(), // dynamic QR only
  exp: z.number().int().optional(),
  sig: z.string(),
});
export type QrPayload = z.infer<typeof QrPayload>;

// ─── API request schemas ────────────────────────────────────────────

export const idempotent = { idempotencyKey: z.string().min(8).max(128) };

/**
 * Every path parameter is a uuid.
 *
 * Passing a raw string through makes Postgres reject it with 22P02, which is
 * not an AppError and so reached users as a 500 — a mistyped URL is not a
 * server fault.
 */
export const IdParam = z.object({ id: z.string().uuid() });

/** On-chain address — keeps admin console input from reaching viem unchecked */
export const AddressInput = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((v) => v as Address);

export const CreateChargeBody = z.object({
  amount: z.coerce.bigint().positive(),
  ...idempotent,
});

export const CreatePaymentBody = z.object({
  qrPayload: z.string().min(1),
  amount: z.coerce.bigint().positive().optional(), // static QR only
  ...idempotent,
});

export const CreateRedemptionBody = z.object({
  amount: z.coerce.bigint().positive(),
  ...idempotent,
});

export const CreateWithdrawalBody = z.object({
  amount: z.coerce.bigint().positive(),
  ...idempotent,
});

export const CreateCancelBody = z.object({
  paymentId: z.string().uuid(),
  amount: z.coerce.bigint().positive(),
  reason: z.string().max(200).optional(),
  ...idempotent,
});

export const DecideCancelBody = z.object({
  approve: z.boolean(),
  ...idempotent,
});

// ─── SSE events ─────────────────────────────────────────────────────

export type SseEvent =
  | {
      type: 'payment.preconfirmed';
      paymentId: string;
      amount: string;
      merchantName: string;
      userName: string;
    }
  | { type: 'payment.completed'; paymentId: string }
  | {
      type: 'cancel.requested';
      cancelId: string;
      paymentId: string;
      amount: string;
      userName: string;
    }
  | {
      type: 'cancel.resolved';
      cancelId: string;
      status: CancelStatus;
      branch: CancelBranch | null;
      failureCode: string | null;
    }
  | { type: 'charge.completed'; chargeId: string; amount: string }
  | { type: 'redemption.completed'; redemptionId: string; amount: string }
  | { type: 'withdrawal.completed'; withdrawalId: string; amount: string };
