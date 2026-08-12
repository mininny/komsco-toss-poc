import type { Address } from '@chak/shared';
import type { PbEntry, PbRef, PbStatus, PbWatchHandle, PrivacyPort } from './port.ts';

/**
 * MockPrivacyPort — 은닉 기장(shielded bookkeeping) 방식.
 *
 * 실제 Privacy Boost의 관찰 가능성 특성을 그대로 모사한다:
 *
 *   shield    LCT를 풀 주소로 실제 이동 (transferFrom)   → 온체인 공개
 *   send      DB 기장만                                  → 온체인에 아무것도 남지 않음 (완전 은닉)
 *   unshield  풀 주소에서 LCT를 실제 이동 (transfer)      → 온체인 공개, LCT 훅 통과
 *
 * 따라서 익스플로러에서 결제는 조회되지 않고, 감사 뷰에서는 평문으로 보인다 —
 * PB 없이도 프라이버시 시연이 성립한다.
 *
 * 불변식 I3: lct.balanceOf(POOL) == Σ(shielded balances)
 *
 * 실제 PB 전환 시 이 파일만 PbPrivacyPort로 교체된다. 도메인 코드는 불변.
 */

export interface MockDeps {
  /** 풀 역할 주소. 허용 목록 내 EOA이며 백엔드가 키를 보유한다. */
  poolAddress: Address;
  /** lct.transferFrom(owner, pool, amount) 를 풀 키로 제출 */
  pullIntoPool(owner: Address, amount: bigint, operationId: string): Promise<string>;
  /** lct.transfer(to, amount) 를 풀 키로 제출 */
  pushOutOfPool(to: Address, amount: bigint, operationId: string): Promise<string>;
  /** 풀 주소의 실제 LCT 잔액 */
  poolLctBalance(): Promise<bigint>;
  store: MockStore;
  /** preconfirmed/completed 모사 지연(ms). 실제 PB의 지연 특성에 맞춘다. */
  preconfirmMs?: number;
  completeMs?: number;
}

/** 은닉 잔액·내역 저장소. API가 Postgres 구현을 주입한다. */
export interface MockStore {
  getBalance(owner: Address): Promise<bigint>;
  /** 잔액 변경과 내역을 원자적으로 적용하며 ref 재실행은 no-op이다. */
  creditAndRecord(entry: Omit<PbEntry, 'at'>): Promise<void>;
  transferAndRecord(entry: Omit<PbEntry, 'at'>): Promise<void>;
  /** owner 행 잠금 중 durable chain effect를 수행한 뒤 debit+내역을 함께 커밋한다. */
  unshieldAndRecord(entry: Omit<PbEntry, 'at'>, effect: () => Promise<void>): Promise<void>;
  history(owner: Address, limit: number): Promise<PbEntry[]>;
  all(range?: { from?: Date; to?: Date }, target?: Address | null): Promise<PbEntry[]>;
  totalShielded(): Promise<bigint>;
}

export class MockPrivacyPort implements PrivacyPort {
  readonly kind = 'mock' as const;

  constructor(private readonly deps: MockDeps) {}

  private ref(kind: string, operationId: string): PbRef {
    if (!operationId) throw new Error(`privacy ${kind} requires an operationId`);
    return `mock:${kind}:${operationId}`;
  }

  async registerAccount(_govWallet: Address): Promise<void> {
    // 풀 키가 지자체지갑 키에서 파생되므로 Mock에서는 별도 등록이 필요 없다.
  }

  /** 예치 — 온체인 공개. 소유자 지갑에서 풀로 실제 LCT가 이동한다. */
  async shield(owner: Address, amount: bigint, operationId: string): Promise<PbRef> {
    const ref = this.ref('shield', operationId);
    await this.deps.pullIntoPool(owner, amount, `privacy:${ref}`);
    await this.deps.store.creditAndRecord({ ref, kind: 'shield', from: owner, to: null, amount });
    return ref;
  }

  /**
   * 은닉 전송 — 온체인 트랜잭션이 발생하지 않는다.
   * LCT는 풀 주소에 그대로 있고 내부 귀속만 바뀐다.
   */
  async send(
    from: Address,
    to: Address,
    amount: bigint,
    memo?: Record<string, string>,
    operationId?: string,
  ): Promise<PbRef> {
    const ref = this.ref('send', operationId ?? memo?.paymentId ?? memo?.cancelRef ?? '');
    await this.deps.store.transferAndRecord({
      ref, kind: 'send', from, to, amount, memo: memo ?? null,
    });
    return ref;
  }

  /** 인출 — 온체인 공개. 풀에서 소유자 지갑으로 실제 LCT가 이동하며 훅을 통과한다. */
  async unshield(owner: Address, amount: bigint, operationId: string): Promise<PbRef> {
    const ref = this.ref('unshield', operationId);
    await this.deps.store.unshieldAndRecord(
      { ref, kind: 'unshield', from: null, to: owner, amount },
      async () => {
        await this.deps.pushOutOfPool(owner, amount, `privacy:${ref}`);
      },
    );
    return ref;
  }

  balanceOf(owner: Address): Promise<bigint> {
    return this.deps.store.getBalance(owner);
  }

  history(owner: Address, limit = 50): Promise<PbEntry[]> {
    return this.deps.store.history(owner, limit);
  }

  /**
   * 지연 특성 모사. 실제 PB는 릴레이 수락 시점이 preconfirmed,
   * 블록 확정이 completed다. Mock에서는 타이머로 두 단계를 재현한다.
   */
  watch(_ref: PbRef, cb: (status: PbStatus, detail?: unknown) => void): PbWatchHandle {
    const pre = setTimeout(() => cb('preconfirmed'), this.deps.preconfirmMs ?? 150);
    const done = setTimeout(() => cb('completed'), this.deps.completeMs ?? 1200);
    return {
      unsubscribe() {
        clearTimeout(pre);
        clearTimeout(done);
      },
    };
  }

  /**
   * 감사 뷰. 실제 PB는 뷰잉 키로 복호화하지만, Mock에서는 기장을 그대로 읽는다.
   * 열람 기록(audit_reads)은 호출부(admin 라우트)가 남긴다.
   */
  async auditDecrypt(
    _auditor: Address,
    target: Address | null,
    range?: { from?: Date; to?: Date },
  ): Promise<PbEntry[]> {
    return this.deps.store.all(range, target);
  }

  poolHoldings(): Promise<bigint> {
    return this.deps.poolLctBalance();
  }

  totalShielded(): Promise<bigint> {
    return this.deps.store.totalShielded();
  }
}
