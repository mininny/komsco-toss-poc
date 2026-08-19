import type { Address } from '@chak/shared';

/**
 * Privacy Boost 통합 경계 (spec §7.2, D8).
 *
 * ┌───────────────────────────────────────────────────────────────────┐
 * │  이 인터페이스 밖으로 PB 구현 세부사항이 새어나가면 안 된다.        │
 * │  실제 PB 서버를 붙일 때 바뀌는 것은 어댑터 구현 하나뿐이고,         │
 * │  도메인 서비스·라우트·프론트는 전혀 손대지 않는다.                  │
 * └───────────────────────────────────────────────────────────────────┘
 *
 * 접점 5곳:
 *   shield   (예치)      충전 2단계               — 입금 사실·금액 공개
 *   send     (은닉 전송)  결제 / 정산 전 취소(S1)  — 완전 은닉
 *   unshield (인출)      정산 1단계 / S2 취소 준비 — 출금 사실·금액 공개, LCT 훅 통과
 *   balanceOf/history                             — 소유자·감사자만
 *   audit                감사 뷰                  — 등록된 감사자에게만
 */

export type PbRef = string;

export interface PbEntry {
  ref: PbRef;
  kind: 'shield' | 'send' | 'unshield';
  from: Address | null;
  to: Address | null;
  amount: bigint;
  at: Date;
  /** 결제/취소 등 도메인 엔티티 역참조 (감사 뷰에서 사용) */
  memo?: Record<string, string> | null;
  /**
   * 이 기록을 어느 계정의 장부에서 읽었는지.
   *
   * PB 감사 응답은 계정별 시야다. 같은 전송이라도 보낸 쪽 장부에는 쓴 노트가
   * 여러 줄로, 받는 쪽 장부에는 실제로 오간 금액이 한 줄로 적힌다. 어느 쪽에서
   * 읽은 것인지 모르면 그 둘을 가릴 수 없다 (도메인의 auditFold가 쓴다).
   */
  viewer?: Address | null;
}

export type PbStatus = 'preconfirmed' | 'completed' | 'failed';

export interface PbWatchHandle {
  unsubscribe(): void;
}

export interface PrivacyPort {
  readonly kind: 'mock' | 'pb';

  /** 풀 계정 생성. 풀 키는 지자체지갑 EOA 키에서 파생되므로 별도 관리 불필요. */
  registerAccount(govWallet: Address): Promise<void>;

  /** 예치 — 공개 트랜잭션 */
  shield(owner: Address, amount: bigint, operationId: string): Promise<PbRef>;

  /** 은닉 전송 — 외부 관찰자에게 보이지 않는다 */
  send(
    from: Address,
    to: Address,
    amount: bigint,
    memo?: Record<string, string>,
    operationId?: string,
  ): Promise<PbRef>;

  /** 인출 — 공개 트랜잭션, LCT 전송 훅을 통과해야 한다 */
  unshield(owner: Address, amount: bigint, operationId: string): Promise<PbRef>;

  /** 은닉 잔액 */
  balanceOf(owner: Address): Promise<bigint>;

  history(owner: Address, limit?: number): Promise<PbEntry[]>;

  /**
   * preconfirmed → completed 두 단계를 콜백으로 전달한다.
   * 승인(preconfirmed)은 1초 미만, 확정(completed)은 3~4초가 목표다.
   */
  watch(ref: PbRef, cb: (status: PbStatus, detail?: unknown) => void): PbWatchHandle;

  /** 감사 뷰 — 등록된 감사자만. 모든 열람이 기록된다. */
  auditDecrypt(
    auditor: Address,
    target: Address | null,
    range?: { from?: Date; to?: Date },
  ): Promise<PbEntry[]>;

  /** I3 대조용: 풀이 실제로 보유한 LCT 총량 */
  poolHoldings(): Promise<bigint>;

  /** I3 대조용: 은닉 잔액의 합 */
  totalShielded(): Promise<bigint>;
}
