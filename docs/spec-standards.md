# 규격 정의서 — 지역사랑상품권 QR Pay 토큰화 PoC

> **문서 위치**: `docs/spec-standards.md`
> **대상**: toss-0 데브넷 배포 기준 (chainId `420120181`), 2026-08
> **관련 문서**: 기획서 · 기술계획서 v2 · [`implementation-spec.md`](implementation-spec.md)(구현 명세) · [`devnet-pb-deployment.md`](devnet-pb-deployment.md)(배포 기록)

---

## 0. 이 문서

### 0.1 목적

이 문서는 PoC가 **어떤 공개 규격을 어디에 어떻게 적용했는지**를 한자리에 모은
것이다. 설계 근거는 기술계획서에, 구현 상세는 `implementation-spec.md`에 있다.
여기서 다루는 것은 네 가지뿐이다.

1. 규격 이름 (원문 표기 그대로)
2. 적용 지점 (코드 위치까지)
3. 준수 범위
4. **의도적으로 규격에서 벗어난 지점** — §13에 따로 모았다

### 0.2 산출물에서의 위치

| #   | 산출물                          | 형태              |
| --- | ------------------------------- | ----------------- |
| 1   | 계획서 (프로세스 · 정책 정의서) | 문서              |
| 2   | 기술 계획서 (기능 · 아키텍처)   | 문서              |
| 3   | 목업                            | 링크              |
| 4   | 코드베이스                      | GitHub 리포지토리 |
| 5   | **규격 정의서 (이 문서)**       | 문서              |

### 0.3 읽는 방식

- **발주처 검토자**는 §1(한눈에) → §13(준수와 이탈) → §7(QR)만 읽어도 된다.
- **후속 개발자**는 §2~§6(온체인) → §8(API) → §12(배포)를 본다.
- **보안 검토자**는 §3(서명) · §9(키·암호) · §13이 대상이다.

표기: **준수** = 규격 그대로, **확장** = 규격 위에 얹음, **이탈** = 규격과 다르게 —
이탈은 전부 §13에 근거와 함께 모여 있다.

---

## 1. 채택 규격 한눈에

| 구분       | 규격                                        | 적용 지점                           | 수준             | 절   |
| ---------- | ------------------------------------------- | ----------------------------------- | ---------------- | ---- |
| 토큰       | **EIP-20 (ERC-20)**                         | mKRW, LCT                           | 준수 + 훅 확장   | §2   |
| 승인       | **EIP-2612** (`permit`)                     | mKRW, LCT                           | 준수             | §3   |
| 서명       | **EIP-712** (typed structured data)         | permit 서명, PB 감사자 서명         | 준수             | §3.2 |
| 조회       | **ERC-5267** (`eip712Domain()`)             | 서명 전 도메인 조회                 | 준수             | §3.2 |
| 에러       | **ERC-6093** (draft, ERC-20 표준 에러)      | OZ v5 ERC20 revert                  | 준수 (OZ 제공)   | §4.1 |
| 인터페이스 | **ERC-165**                                 | `supportsInterface` (AccessControl) | 준수 (OZ 제공)   | §5   |
| 트랜잭션   | **EIP-1559** (type-2)                       | 릴레이어 제출 전량                  | 준수             | §6.2 |
| 트랜잭션   | **EIP-155** (chainId 재생 방지)             | 전 서명                             | 준수             | §6.2 |
| 체인       | **OP Stack (Bedrock)**                      | toss-0 L2 (외부 제공)               | 이용             | §6.1 |
| 키 파생    | **BIP-39 / BIP-32 / BIP-44**                | `m/44'/60'/0'/0/{index}`            | 준수             | §9   |
| 대칭 암호  | **AES-256-GCM** (NIST SP 800-38D)           | 키스토어 (개인키·PB 니모닉)         | 준수             | §9   |
| MAC        | **HMAC-SHA256** (RFC 2104 / FIPS 180-4)     | **QR 서명**                         | 준수             | §7.3 |
| 비밀번호   | **scrypt** (RFC 7914)                       | 데모 게이트 계정                    | 준수             | §9   |
| 인증 토큰  | **JWT / JWS HS256** (RFC 7519 / 7515)       | 게이트 토큰, 페르소나 세션          | 준수             | §8.1 |
| 인코딩     | **base64url** (RFC 4648 §5)                 | QR 페이로드                         | 준수             | §7.4 |
| 심볼       | **ISO/IEC 18004** (QR Code)                 | QR 생성·판독                        | 준수 (여백 이탈) | §7.5 |
| 실시간     | **Server-Sent Events** (WHATWG HTML)        | 결제·취소 알림                      | 준수             | §8.3 |
| 스캐너     | **Barcode Detection API** (WICG)            | Android Chrome 경로                 | 선택적 사용      | §7.8 |
| 카메라     | **Media Capture and Streams** (W3C)         | `getUserMedia`                      | 준수             | §7.8 |
| 앱         | **Web App Manifest / Service Worker** (W3C) | PWA 설치·오프라인 셸                | 준수             | §8.6 |
| 식별자     | **RFC 4122 UUID v4**                        | 모든 엔티티 ID                      | 준수             | §10  |
| 시각       | **ISO 8601 / RFC 3339**                     | API 응답 전량                       | 준수             | §10  |
| 프라이버시 | **Privacy Boost SDK** `1.1.0-rc.6`          | 은닉 전송·감사                      | 외부 SDK         | §11  |
| 결제 QR    | ~~EMVCo QR Code Specification (MPM)~~       | **미채택**                          | 이탈             | §7.9 |

---

## 2. 토큰 규격 — ERC-20 (EIP-20)

### 2.1 두 토큰 제원

| 항목           | mKRW                                         | LCT                                          |
| -------------- | -------------------------------------------- | -------------------------------------------- |
| 컨트랙트       | `KRWMock.sol`                                | `LocalCurrencyToken.sol`                     |
| `name()`       | `Mock KRW Stablecoin`                        | `Local Currency Token`                       |
| `symbol()`     | `mKRW`                                       | `LCT`                                        |
| `decimals()`   | **0**                                        | **0**                                        |
| 표준           | ERC-20 + ERC-20Permit                        | ERC-20 + ERC-20Permit                        |
| 역할           | 원화 스테이블코인 목업 (담보)                | 지역사랑상품권 (사용처 제한 화폐)            |
| 발행 권한      | `OPERATOR_ROLE` (온램프 목업)                | `EXCHANGE_ROLE` (= ChakExchange만)           |
| 소각 권한      | `OPERATOR_ROLE` (`burnFrom`, 리셋용)         | `EXCHANGE_ROLE` (정산 시)                    |
| 전송 정책      | 없음 (담보 입금 제한만, §2.5)                | **정책 훅 전량 통과** (§2.4)                 |
| 총 발행량 모델 | 온램프 목업이 발행                           | `= mKRW.balanceOf(Exchange)` (불변식 I1)     |
| 데브넷 주소    | `0x33E45b187da34826aBCEDA1039231Be46f1b05Af` | `0x2A590C461Db46bca129E8dBe5C3998A8fF402e76` |

### 2.2 ERC-20 표준 인터페이스 준수

OpenZeppelin Contracts **5.1.0**의 `ERC20`을 상속하므로 표준 표면은 전량 제공된다.

| 항목                                                  | mKRW | LCT | 비고                                 |
| ----------------------------------------------------- | ---- | --- | ------------------------------------ |
| `totalSupply()` `balanceOf()` `allowance()`           | ✓    | ✓   | 표준 그대로                          |
| `transfer()` `transferFrom()` `approve()`             | ✓    | ✓   | LCT는 정책 훅에서 revert 가능 (§2.4) |
| `Transfer` `Approval` 이벤트                          | ✓    | ✓   | 표준 그대로                          |
| `name()` `symbol()` `decimals()` (선택 메타데이터)    | ✓    | ✓   | `decimals` = 0                       |
| `permit()` `nonces()` `DOMAIN_SEPARATOR()` (EIP-2612) | ✓    | ✓   | §3                                   |
| `eip712Domain()` (ERC-5267)                           | ✓    | ✓   | §3.2                                 |
| ERC-6093 표준 에러                                    | ✓    | ✓   | §4.1                                 |

> 실제 `approve` 트랜잭션은 시퀀서 허용 목록 제약으로 사용하지 않는다. 표면은
> 표준대로 존재하되 운영 경로는 `permit`이다 (§3.1).

### 2.3 `decimals = 0` — 원 단위 정수

1코인 = 1원으로 고정한다. ERC-20에서 `decimals`는 선택 메타데이터이고 0도 적법하다.

- **얻는 것**: 스케일링이 없으므로 부동소수 오차와 라운딩 규칙 불일치가 원천적으로
  생기지 않는다. 금액은 백엔드·프론트·컨트랙트 전 구간에서 정수 `bigint`다
  (`packages/shared/src/amount.ts`).
- **잃는 것**: 18자리를 가정하는 외부 지갑 UI는 금액을 잘못 표시한다. 실제
  스테이블코인(보통 6자리 또는 18자리)과 연동할 때는 **스케일 변환 계층이 필요**하다.
- 할인 분해도 정수 연산으로 못 박았다 — 보조금은 내림, 잔여 1원은 사용자 부담.
  컨트랙트 `previewCharge`와 프론트 `splitCharge`가 **같은 식**을 쓴다.

```
subsidyAmount = gross × discountRateBps / 10000   (내림)
payerAmount   = gross − subsidyAmount
```

### 2.4 LCT 전송 정책 훅 — 표준 위에 얹은 확장

`LocalCurrencyToken._update()`가 모든 전송·발행·소각 경로에서 양쪽 당사자를 검사한다
(OZ v5의 단일 훅 지점).

**허용되는 상대 (5종)**

| 대상                       | 판정 근거                            |
| -------------------------- | ------------------------------------ |
| KYC 유효 사용자 지자체지갑 | `KYCRegistry.isValid(account)`       |
| 활성 가맹점 지갑           | `MerchantRegistry.isActive(account)` |
| 프라이버시 풀              | `privacyPool` 주소 일치              |
| 프라이버시 릴레이어        | `privacyRelayer` 주소 일치           |
| Exchange (금고)            | `exchange` 주소 일치                 |

그 외 전량 `TransferNotAllowed(account)`로 revert한다. 추가로 `frozen[account]`면
`AccountFrozen`, `paused`면 `TokenPaused`다.

**규격 관점에서 중요한 결론** — LCT는 **ERC-20 인터페이스를 완전히 구현하지만,
임의의 두 주소 간 전송이 성공한다는 ERC-20의 통상적 기대는 성립하지 않는다.**
외부 지갑·DEX·거래소는 이 토큰을 정상적으로 다룰 수 없으며, 이는 사고가 아니라
설계 목표(I2 — 개인지갑에 LCT가 존재하지 않는다)다.

풀에서 나오는 인출(unshield)도 같은 훅을 지나므로 **풀 안으로 숨어도 정책 밖으로
나갈 수 없다.**

**비표준 확장 표면**

| 함수                                      | 성격      | 제약                                                     |
| ----------------------------------------- | --------- | -------------------------------------------------------- |
| `canTransfer(from, to) → bool`            | 조회 확장 | 훅 프리플라이트. 백엔드·프론트가 사전 차단에 사용        |
| `freeze/unfreeze(address)`                | 운영 권한 | `OPERATOR_ROLE`                                          |
| `pause(bool)`                             | 운영 권한 | `OPERATOR_ROLE`                                          |
| `forceTransfer(from, to, amount, reason)` | 강제 회수 | **`from`이 동결 상태**이고 **`to`가 정책 통과**여야 실행 |
| `logAuditRead(target, from, to, digest)`  | 감사 기록 | 등록된 감사자 EOA만                                      |

`forceTransfer`조차 목적지 정책 검사를 통과해야 한다 — 운영자 권한으로도 개인지갑에
LCT를 보낼 수 없다(I2 보존).

### 2.5 mKRW 담보 입금 제한 — 표준 이탈

`KRWMock._update()`는 **금고(Exchange) 주소로 들어오는 입금**을 Exchange 자신과
SubsidyTreasury의 호출로 제한한다 (`KRWMock.sol:64-74`).

- **이유**: 표준 ERC-20이라면 누구든 금고에 1원을 보내 `담보 == 발행량` 등호를 깰 수
  있다. 목업 토큰이므로 등호를 지키는 쪽을 택했다.
- **실서비스 전환 시**: 실제 스테이블코인에는 이 제한을 걸 수 없다. 불변식을
  **`담보 >= 발행량`으로 약화**하거나 잔여분 회수 경로를 별도로 두어야 한다.
  (§13에 재수록)

### 2.6 담보 불변식 I1 — 4개 진입점

`mKRW.balanceOf(Exchange) == LCT.totalSupply()`

| 연산                         | 담보 변화                              | 발행량 변화           |
| ---------------------------- | -------------------------------------- | --------------------- |
| `charge(gross)`              | `+payerAmount +subsidyAmount = +gross` | `+gross`              |
| `redeem(amount)`             | `−amount`                              | `−amount`             |
| 결제 (풀 내부 은닉 전송)     | `0`                                    | `0`                   |
| `cancelBeforeRedeem(amount)` | `0`                                    | `−amount +amount = 0` |
| `cancelAfterRedeem(amount)`  | `+amount`                              | `+amount`             |
| `withdraw` (정산→개인지갑)   | `0`                                    | `0`                   |
| `forceTransfer`              | `0`                                    | `0`                   |

배포 직후 `0 == 0`에서 시작하고 모든 진입점이 양변을 동액 변동시키므로 등호가
유지된다. Foundry invariant 테스트가 1000회 × 50단계 퍼즈와 결정론 시나리오
양쪽으로 확인한다.

---

## 3. 승인·서명 규격 — EIP-2612 / EIP-712 / ERC-5267

### 3.1 `approve` 대신 `permit`을 쓰는 이유 (설계 결정 D1·D2)

toss-0 데브넷 시퀀서는 **허용 목록에 있는 10개 주소만 트랜잭션을 제출**할 수 있다.
사용자 지갑이 직접 `approve`를 보내는 방식은 지갑 5개만으로 허용 목록을 소진한다.

2026-07-30 실측으로 게이팅의 성격을 확정했다.

| 테스트                                                       | 결과                                     |
| ------------------------------------------------------------ | ---------------------------------------- |
| 허용 목록 밖 주소에서 직접 제출                              | **거부** (`-32100 transaction rejected`) |
| 릴레이어가 제출하고 `owner`가 허용 목록 밖인 `permit` 18건   | **전건 성공**                            |
| 릴레이어가 제출하고 `payer`·`recipient`가 모두 밖인 `charge` | **성공**                                 |

> **시퀀서는 트랜잭션 발신자(sender)만 게이팅한다.** 허용 목록 밖 주소도 토큰을
> 보유하고 자신을 대상으로 한 이동을 받을 수 있다.

따라서 **모든 승인은 EIP-2612 `permit`** 이다. 백엔드가 지갑 키로 오프체인 서명을
만들고, 릴레이어가 제출한다. 지갑별 가스 지급 절차가 소멸한다. 커스터디 모델에서
기능 손실이 없으므로 허용 목록이 확장되더라도 이 모델을 유지한다.

### 3.2 EIP-712 도메인과 `Permit` 타입

**타입 구조체** (EIP-2612 규격 그대로)

```solidity
Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)
```

**도메인은 하드코딩하지 않는다.** 서명 직전 토큰 컨트랙트의 `eip712Domain()`
(**ERC-5267**)을 읽어 `name` `version` `chainId` `verifyingContract`를 채운다
(`apps/api/src/domain/provisioning.ts:263`). 컨트랙트가 바뀌었는데 서명이 조용히
깨지는 사고를 막기 위해서다.

| 파라미터                   | 값                                                     |
| -------------------------- | ------------------------------------------------------ |
| `domain.name`              | 토큰의 `eip712Domain()[1]`                             |
| `domain.version`           | 토큰의 `eip712Domain()[2]` (OZ 기본 `"1"`)             |
| `domain.chainId`           | `420120181`                                            |
| `domain.verifyingContract` | 토큰 주소                                              |
| `primaryType`              | `Permit`                                               |
| `value`                    | `type(uint256).max` (무제한 1회성)                     |
| `nonce`                    | 토큰의 `nonces(owner)` 조회값                          |
| `deadline`                 | 서명 시각 + **365일**                                  |
| 서명 분해                  | `r` = `sig[0:32]`, `s` = `sig[32:64]`, `v` = `sig[64]` |

이미 allowance가 있으면 서명·제출을 건너뛴다 (재실행 안전).

### 3.3 승인 4종 매트릭스

프로비저닝 1회에 아래 네 건의 `permit`이 나간다. **spender는 `transferFrom`을
_호출하는 주체_** 이므로 하나로 겸용할 수 없다.

| #   | 소유자                   | spender                   | 토큰 | 용도                       |
| --- | ------------------------ | ------------------------- | ---- | -------------------------- |
| 1   | 사용자 개인지갑          | `ChakExchange`            | mKRW | 충전                       |
| 2   | 사용자·가맹점 지자체지갑 | 프라이버시 릴레이어(idx4) | LCT  | shield / 은닉 전송         |
| 3   | 가맹점 정산지갑          | `ChakExchange`            | mKRW | 정산 후 취소 (S3)          |
| 4   | 가맹점 정산지갑          | `RELAYER_A`               | mKRW | 출금 (정산지갑 → 개인지갑) |

`#4`가 없으면 출금이 `ERC20InsufficientAllowance`로 실패한다.
`#2`의 spender를 실제 PB 풀이 아니라 릴레이어로 두는 이유는 §11.2에 있다.

### 3.4 서명자와 제출자의 분리

| 행위                  | 키를 쥔 주체                         | 체인에 제출하는 주체        |
| --------------------- | ------------------------------------ | --------------------------- |
| `permit` 서명         | 사용자·가맹점 지갑 (백엔드 커스터디) | RELAYER_A                   |
| 충전·정산·출금        | —                                    | RELAYER_A                   |
| 취소                  | —                                    | RELAYER_B (nonce 레인 분리) |
| PB 예치 제출          | —                                    | PB_RELAYER (idx4)           |
| 감사 열람 기록        | 감사자 EOA (idx5)                    | 감사자 EOA                  |
| 명부·동결·예산·온램프 | 운영자 (idx1)                        | 운영자                      |

사용자·가맹점 지갑은 **토큰을 보유하기만 하고 트랜잭션을 제출하지 않는다.**

---

## 4. 에러 규격

### 4.1 ERC-6093 (draft) — ERC-20 표준 에러

OZ v5의 `ERC20`은 문자열 revert 대신 ERC-6093 커스텀 에러를 던진다. 프로젝트는 이를
그대로 쓰고, 정책 검증 스크립트가 `IERC20Errors`를 직접 임포트해 셀렉터로 판정한다
(`contracts/script/VerifyPolicy.s.sol:7`).

| 에러                         | 발생 지점                |
| ---------------------------- | ------------------------ |
| `ERC20InsufficientBalance`   | 잔액 부족 전송           |
| `ERC20InsufficientAllowance` | 승인 없이 `transferFrom` |
| `ERC20InvalidReceiver` 등    | 표준 정의 그대로         |

### 4.2 프로젝트 커스텀 에러

| 컨트랙트             | 에러                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ChakExchange`       | `NotKYCValid` `NotActiveMerchant` `PayerNotLinked` `RefAlreadyUsed` `InsufficientMerchantFunds` `ZeroAmount` `InvalidDiscountRate` `ZeroAddress` |
| `LocalCurrencyToken` | `TransferNotAllowed` `AccountFrozen` `TokenPaused` `RecoverySourceNotFrozen` `InvalidRecoveryDestination` `NotConfiguredAuditor` `ZeroAddress`   |
| `KRWMock`            | `UnauthorizedCollateralDeposit` `CollateralPolicyAlreadySet` `ZeroAddress`                                                                       |
| `KYCRegistry`        | `ZeroAddress` `ExpiryInPast`                                                                                                                     |
| `MerchantRegistry`   | `ZeroAddress` `AlreadyRegistered` `NotRegistered`                                                                                                |
| `SubsidyTreasury`    | `OnlyExchange` `InsufficientBudget` `ZeroAddress`                                                                                                |

온체인 에러는 백엔드에서 §8의 API 에러 코드로 번역되어 한국어 문구까지 함께 내려간다
(`packages/shared/src/types.ts`). 예: `InsufficientBudget` → `SUBSIDY_EXHAUSTED`
("금일 판매가 마감되었습니다").

### 4.3 온체인 멱등성 — `bytes32 ref`

`ChakExchange`의 네 진입점은 `usedRef[ref]` 맵을 공유한다. `ref`는 백엔드
엔티티 UUID의 `keccak256`이며 **전역 유일**해야 한다. 재실행은
`RefAlreadyUsed(ref)`로 거부된다 (설계 결정 D5).

---

## 5. 권한 규격 — OpenZeppelin AccessControl (ERC-165)

역할 상수는 `keccak256(역할명)`이다. `DEFAULT_ADMIN_ROLE`은 32바이트 0이다.

| 역할                 | `bytes32` 값                                                         | 쥐는 곳               | 할 수 있는 일                          |
| -------------------- | -------------------------------------------------------------------- | --------------------- | -------------------------------------- |
| `DEFAULT_ADMIN_ROLE` | `0x0000…0000`                                                        | 배포 키 (idx0)        | 배선(`setExchange` 등), 역할 부여·회수 |
| `OPERATOR_ROLE`      | `0x97667070c54ef182b0f5858b034beac1b6f3089aa2d3188bb1e8929f4fa9b929` | 운영자 (idx1)         | 명부, 동결, 예산, 온램프, 강제 회수    |
| `RELAYER_ROLE`       | `0xe2b7fb3b832174769106daebcfd6d1970523240dda11281102db9363b83b0dc4` | 릴레이어 (idx2,3,7,9) | Exchange 진입점 4개                    |
| `EXCHANGE_ROLE`      | `0x28d62fc77014de57a1bbaa8212ff0979fa61ab00d377b4b8d9762048fb419961` | Exchange 컨트랙트     | LCT 발행·소각                          |

`EXCHANGE_ROLE`은 `LocalCurrencyToken.setExchange()`가 부여하며, 교체하면 옛 주소에서
자동 회수된다. AccessControl은 ERC-165 `supportsInterface`를 제공하므로 여섯 컨트랙트
모두 인터페이스 조회에 응답한다.

---

## 6. 체인 · 트랜잭션 규격

### 6.1 체인 제원 (실측, 2026-07-30)

| 항목            | 값                                          |
| --------------- | ------------------------------------------- |
| 네트워크        | toss-0 (OP Stack L2, Bedrock)               |
| RPC             | `https://toss-0.optimism.io/rpc`            |
| 익스플로러      | `https://toss-0.blockexplorer.optimism.io/` |
| chainId         | **420120181** (`0x190a8675`)                |
| 클라이언트      | `reth/v2.3.0`                               |
| 블록 타임       | **1초**                                     |
| 블록 가스 리밋  | 60,000,000                                  |
| baseFee         | ~251 wei                                    |
| `eth_gasPrice`  | ~1,000,251 wei (≈0.001 gwei)                |
| 가스 토큰       | ETH                                         |
| OP 프리디플로이 | 존재                                        |

### 6.2 트랜잭션 규격

| 항목          | 규격                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------ |
| 트랜잭션 타입 | **EIP-1559 type-2** (`maxFeePerGas` / `maxPriorityFeePerGas`)                              |
| 재생 방지     | **EIP-155** — chainId를 서명에 포함                                                        |
| 수수료 산정   | `estimateFeesPerGas` 결과를 짧게 캐시해 재사용 (`apps/api/src/chain/txQueue.ts:393`)       |
| nonce 관리    | 릴레이어별 DB 레인(`relayer_nonces`)에서 `FOR UPDATE`로 직렬 발급, 부팅 시 체인과 재동기화 |
| 재전송        | 미포함 시 수수료를 올려 같은 nonce로 교체 (type-2는 두 필드, 레거시는 `gasPrice`)          |
| 멱등 제출     | `chain_txs.operation_key` UNIQUE — 재시작·중복 워커가 같은 트랜잭션으로 수렴               |
| 확정 판정     | 영수증 수신 + 상태 `success`. 결제 UX는 preconfirm 2단계 (§11.4)                           |

### 6.3 시퀀서 sender 허용 목록 (외부 제약)

체인 규격이 아니라 **이 데브넷의 운영 정책**이다. 트랜잭션을 제출하는 주소는 6개다
(§3.4). 사용자·가맹점 지갑 18개는 허용 목록이 필요 없고 가스도 필요 없다.

### 6.4 가스 비용 산출 규격

데브넷 가스는 사실상 무료이므로(baseFee 251 wei) **원화 환산은 측정이 아니라 모델**이다.
`/admin/report`가 가정값을 응답에 함께 실어 내린다 (설계 결정 D9).

```
건당 온체인 비용(원) = gasUsed(측정) × 가정_가스가격(gwei) × 1e-9 × 가정_ETH_KRW
```

| 파라미터             | 기본 가정값 | 환경변수                     |
| -------------------- | ----------- | ---------------------------- |
| 가스 가격            | 0.001 gwei  | `REPORT_GAS_PRICE_GWEI`      |
| ETH/KRW              | 4,500,000   | `REPORT_ETH_KRW`             |
| 현행 오픈뱅킹 수수료 | 40원        | `REPORT_OPENBANKING_FEE_KRW` |
| 현행 펌뱅킹 수수료   | 350원       | `REPORT_FIRMBANKING_FEE_KRW` |

> **한계 명시**: 이 모델은 **L2 실행 가스만** 반영한다. OP Stack에는 L1 데이터
> 가용성 수수료가 별도로 붙으므로, 메인넷급 환경으로 외삽할 때는 L1 항을 더해야
> 실제 비용이 된다. 데브넷에서는 측정 가능한 값이 `gasUsed`뿐이라 그것만 실측으로
> 표기한다.

---

## 7. QR 규격

가맹점 제시형(MPM, Merchant-Presented Mode) 2종이다. **서버가 발급하고 HMAC으로
서명**하므로, QR을 위조해 결제를 다른 가맹점으로 돌리는 오결제 공격이 차단된다.

구현: 발급·검증 `apps/api/src/qr.ts`, 스키마 `packages/shared/src/types.ts`,
판독 `packages/ui/src/QrScanner.tsx`, 표시 `packages/ui/src/components.tsx:494`.

### 7.1 유형 2종

| 항목           | 정적 QR (static)           | 동적 QR (dynamic)               |
| -------------- | -------------------------- | ------------------------------- |
| 발급           | `GET /merchant/qr`         | `GET /merchant/qr?amount=30000` |
| 금액           | 없음 — 사용자가 입력       | 페이로드에 포함                 |
| `nonce`        | 없음                       | 128비트 난수, **1회용**         |
| 유효기간       | 없음 (계속 유효)           | **300초 (5분)**                 |
| DB 기록        | 없음                       | `qr_codes` 행 생성              |
| 재사용         | 정상 동작 (반복 결제 전제) | 2회차 `QR_ALREADY_USED`         |
| 이중 스캔 방어 | 멱등성 키에만 의존         | nonce + 멱등성 키 **2중**       |
| 용도           | 계산대 스티커·POS 옆 게시  | 금액이 정해진 1건 결제          |

### 7.2 페이로드 스키마

```json
{
  "v": 1,
  "merchantId": "c5252509-7f80-4fb7-8345-3498f…",
  "amount": 30000,
  "nonce": "9f2c…(32 hex)",
  "exp": 1755052800,
  "sig": "…(64 hex)"
}
```

| 필드         | 타입                | 필수   | 제약 · 설명                                   |
| ------------ | ------------------- | ------ | --------------------------------------------- |
| `v`          | 정수 리터럴 `1`     | 필수   | 페이로드 버전. `1` 이외는 파싱 거부           |
| `merchantId` | 문자열 (UUID v4)    | 필수   | `actors.id`. 이름이 아니라 식별자를 싣는다    |
| `amount`     | 양의 정수           | 동적만 | **원 단위 정수** (decimals 0). 없으면 정적 QR |
| `nonce`      | 32자 hex (16바이트) | 동적만 | `crypto.randomBytes(16)`. `qr_codes.nonce` PK |
| `exp`        | 정수 (Unix 초)      | 동적만 | 발급 + 300초                                  |
| `sig`        | 64자 hex            | 필수   | HMAC-SHA256 (§7.3)                            |

스키마는 zod로 강제되며, 형식이 어긋나면 `QR_INVALID`(400)다.

### 7.3 서명 규격 — HMAC-SHA256

**정규화(canonical) 문자열** — 서명 대상 바이트를 일의적으로 고정한다. 키 순서 고정,
구분자 고정, 없는 값은 빈 문자열이다 (`apps/api/src/qr.ts:16`).

```
v={v}&merchantId={merchantId}&amount={amount|""}&nonce={nonce|""}&exp={exp|""}
```

| 항목        | 규격                                                                    |
| ----------- | ----------------------------------------------------------------------- |
| 알고리즘    | **HMAC-SHA256** (RFC 2104, FIPS 180-4)                                  |
| 키          | `QR_HMAC_SECRET` 환경변수. 서버에만 존재하며 클라이언트로 나가지 않는다 |
| 출력 인코딩 | 소문자 hex 64자                                                         |
| 비교        | **`timingSafeEqual`** — 길이 선검사 후 상수시간 비교                    |
| 서명 범위   | `sig`를 제외한 전 필드                                                  |

정규화가 필요한 이유는 명확하다. JSON 키 순서나 공백이 달라지면 같은 뜻의
페이로드가 다른 바이트가 되고, 검증이 환경에 따라 갈린다.

### 7.4 인코딩 · URI 규격

```
JSON → UTF-8 바이트 → base64url(RFC 4648 §5, 패딩 없음) → "chak://pay?d=" + 인코딩값
```

| 유형    | JSON 길이 | base64url 길이 | 최종 URI 길이 |
| ------- | --------- | -------------- | ------------- |
| 동적 QR | 207자     | 276자          | **289자**     |
| 정적 QR | 132자     | 176자          | **189자**     |

(실측값. `merchantId` UUID 36자·`sig` 64자·`nonce` 32자 기준)

- 스킴은 `chak://pay`다. 커스텀 스킴이므로 **딥링크 등록 없이도** 텍스트로 붙여넣어
  결제할 수 있다(데스크톱 시연 경로).
- 판독기는 `chak://pay?d=` 접두사가 없는 순수 base64url도 받는다 (`qr.ts:78`).

### 7.5 심볼 규격 — ISO/IEC 18004

`qrcode` 1.5.x로 생성한다. 라이브러리 기본값을 그대로 쓰되, 실제 생성 결과를 측정해
아래로 확정했다.

| 항목             | 동적 QR        | 정적 QR   |
| ---------------- | -------------- | --------- |
| 인코딩 모드      | **Byte 모드**  | Byte 모드 |
| 심볼 버전        | **버전 13**    | 버전 10   |
| 모듈 수          | **69 × 69**    | 57 × 57   |
| 오류 정정 수준   | **M (약 15%)** | M         |
| 여백(quiet zone) | **1모듈**      | 1모듈     |

- base64url은 소문자를 포함하므로 QR **영숫자(alphanumeric) 모드를 쓸 수 없고**
  Byte 모드로 떨어진다. 위 버전은 그 결과다.
- **여백 1모듈은 ISO/IEC 18004 권고(4모듈)보다 좁다.** 화면 표시에서는 문제되지
  않으나, **인쇄물로 배포한다면 4모듈로 올려야 한다** (§13에 재수록).
- 버전 13(69×69)은 인쇄 시 모듈당 최소 크기 확보가 필요하다. 금액을 URI에서 빼고
  서버 조회로 돌리면 버전을 낮출 수 있으나, 오프라인 표시 요구와 상충한다.

### 7.6 검증 절차 — 순서가 규격이다

`decodeQr()` → `verifyQr()` 순으로 아래를 수행한다. 각 단계 실패는 고정된 코드를
낸다.

| 순서 | 검사                                  | 실패 코드         | HTTP |
| ---- | ------------------------------------- | ----------------- | ---- |
| 1    | base64url 디코드 · JSON 파싱 · 스키마 | `QR_INVALID`      | 400  |
| 2    | **HMAC 서명** (`timingSafeEqual`)     | `QR_INVALID`      | 400  |
| 3    | `exp` 만료                            | `QR_EXPIRED`      | 400  |
| 4    | `nonce` 존재 확인 (동적)              | `QR_INVALID`      | 400  |
| 5    | `nonce` 미사용 확인 (동적)            | `QR_ALREADY_USED` | 409  |
| 6    | 금액 결정 — 정적이면 사용자 입력 필수 | `QR_INVALID`      | 400  |

이어서 결제 도메인이 가맹점 활성 · 사용자 KYC 유효 · 동결 여부를 체인에서 확인한다.

**금액을 2단계에서 강제하지 않는 이유** — 정적 QR은 금액이 없는 것이 정상이고,
결제 확인 화면은 금액 입력 전에 **가맹점 이름을 먼저 보여야** 한다. 사용자가
잘못된 QR을 알아채는 지점이 그 이름이다. 판독 단계에서 `decodeQr`은 nonce를
소비하지 않는다 — 미리보기(`/payments/preview`)가 결제를 태우면 안 되기 때문이다.

### 7.7 중복 결제 방어 — 2중

1. **멱등성 키** — 모든 변경 API가 `idempotencyKey`를 요구한다. `(caller, key)`가
   기본키라 재시도는 DB에서 흡수되고 기존 응답이 그대로 반환된다 (§8.2).
2. **nonce 1회성** — 동적 QR은 `qr_codes.nonce` PK와 `payments.qr_nonce UNIQUE`로
   묶여 있어, **다른 멱등성 키로 두 번 스캔해도 두 번째는 DB 제약에서 실패**한다.

> **정적 QR의 한계를 명시한다.** 정적 QR에는 nonce를 붙일 수 없다 — 반복 결제가
> 정상 동작이기 때문이다. 따라서 정적 QR의 이중 결제 방어는 멱등성 키 한 겹뿐이다.

### 7.8 판독기(스캐너) 규격

**입력 경로 3종**

| 모드     | 조건                                                     | 용도                                     |
| -------- | -------------------------------------------------------- | ---------------------------------------- |
| `camera` | `getUserMedia` + **보안 컨텍스트**(HTTPS 또는 localhost) | 실제 스캔                                |
| `image`  | 항상 가능                                                | 사진 촬영·선택, 클립보드 붙여넣기        |
| `paste`  | 항상 가능                                                | 페이로드 문자열 직접 입력(데스크톱 시연) |

**디코더 2종**

| 디코더                    | 사용 조건                   | 비고                            |
| ------------------------- | --------------------------- | ------------------------------- |
| **Barcode Detection API** | `BarcodeDetector`가 있을 때 | Android Chrome. 네이티브·저전력 |
| **jsQR** 1.4              | 그 외 전량                  | **iOS Safari는 항상 이 경로**   |

**성능·동작 파라미터** (`packages/ui/src/QrScanner.tsx`)

| 항목               | 값                                                     |
| ------------------ | ------------------------------------------------------ |
| 카메라 제약        | `facingMode: { ideal: 'environment' }`, `audio: false` |
| 프레임 디코드 상한 | **10fps** (100ms 간격) — 발열·배터리 억제              |
| 카메라 다운스케일  | 긴 변 **480px**                                        |
| 이미지 다운스케일  | 긴 변 **1000px**                                       |
| jsQR 옵션          | `inversionAttempts: 'attemptBoth'` (반전 코드도 시도)  |
| iOS                | `playsinline` 강제 — 전체화면 전환 방지                |
| 중복 발화 방지     | 한 번 인식하면 콜백 1회만 (`firedRef`)                 |

화면에는 **"가맹점명 반드시 확인"** 경고 태그가 스캐너 위에 상시 표시된다. QR
서명이 위조를 막고, 이 태그가 사람 눈에서 한 겹 더 막는다.

### 7.9 EMVCo MPM과의 관계 — 미채택, 그리고 그 대가

현행 지역사랑상품권·제로페이 QR은 **EMVCo QR Code Specification (Merchant-Presented
Mode)** 계열이다. 이 PoC는 채택하지 않았다.

| 축             | 이 PoC (`chak://pay`)         | EMVCo MPM                                     |
| -------------- | ----------------------------- | --------------------------------------------- |
| 데이터 구조    | JSON → base64url → 커스텀 URI | TLV (ID-Length-Value) 평문 문자열             |
| 무결성         | **HMAC-SHA256 서버 서명**     | CRC 체크섬 (전송 오류 검출용, 위조 방지 아님) |
| 정적/동적 구분 | `amount`·`nonce` 유무         | Point of Initiation Method 태그               |
| 통화 표기      | 없음 (원 단위 고정)           | ISO 4217 통화 코드                            |
| 가맹점 식별    | 시스템 내부 UUID              | 스킴별 가맹점 ID 체계                         |
| 상호운용       | **이 시스템 안에서만**        | 여러 결제사업자 앱이 같은 QR을 읽음           |

**미채택 근거** — PoC의 가설은 "정산 갭 · 수수료 · 대사 · 접근제어"이지 QR
상호운용이 아니다. EMVCo TLV에는 서명 필드가 없어 오결제 방지를 하려면 어차피
확장 태그를 써야 하고, 그 확장은 표준 준수의 이점을 지운다.

**실서비스 전환 시 필요한 작업** — 기존 가맹점 QR 인프라와 붙이려면 다음이 필요하다.

1. EMVCo TLV 파서·생성기 추가 (CRC 포함)
2. 가맹점 식별자를 내부 UUID에서 **기존 가맹점 번호 체계로 매핑**
3. 서명은 EMVCo 추가 데이터 필드(선택 영역)에 싣거나, 서버 조회형 동적 QR로 전환
4. 통화·국가·MCC 등 필수 태그 채움

현재 구조는 위 1~4를 **QR 계층에서만** 흡수할 수 있게 격리되어 있다 — 결제 도메인은
`verifyQr()`의 반환값 `{merchantId, amount, nonce}`만 본다.

---

## 8. API · 전송 규격

REST + JSON. 모든 변경 요청은 멱등성 키를 요구하고, 실시간 통지는 SSE 단일 채널이다.

### 8.1 인증 · 인가

문은 하나(데모 게이트)이고, 그 안에서 페르소나 역할로 나뉜다.

| 계층          | 규격                                                                     |
| ------------- | ------------------------------------------------------------------------ |
| 계정 저장     | `app_users` 테이블. **발급은 CLI(`pnpm users add`)로만** — 가입 API 없음 |
| 비밀번호 해시 | **scrypt** (RFC 7914) `N=16384, r=8, p=1`, salt 16바이트, 키 64바이트    |
| 해시 포맷     | `scrypt$N$r$p$base64(salt)$base64(key)`                                  |
| 비교          | `timingSafeEqual`                                                        |
| 게이트 토큰   | **JWT HS256**, TTL **7일**, `x-chak-gate` 헤더                           |
| 페르소나 세션 | **JWT HS256**, TTL **12시간**, `Authorization: Bearer`                   |
| 시도 제한     | 같은 IP·아이디 조합 **15분 내 10회** 실패 시 429                         |
| 운영자 권한   | `app_users.is_admin` 표시가 있는 계정에만 발급. 없으면 403               |
| 무인증 경로   | `/health`, `/auth/signin` **둘뿐**                                       |

프런트를 우회해 `curl`로 두드려도 401이며, 가입 경로는 서버에 없으므로 404다.

**공통 에러 봉투**

```json
{
  "error": {
    "code": "MERCHANT_FUNDS_SHORT",
    "message": "가맹점 정산 잔액이 부족합니다",
    "detail": {}
  }
}
```

코드와 한국어 문구의 대응은 `packages/shared/src/types.ts`의 `ErrorCode` 한 곳에서
정의되고 프런트·백엔드가 함께 쓴다.

### 8.2 멱등성 규격

| 항목               | 규격                                                      |
| ------------------ | --------------------------------------------------------- |
| 필드               | `idempotencyKey` — 8~128자 문자열, **모든 변경 API 필수** |
| 키 범위            | `(caller_id, key)` 복합 기본키                            |
| 요청 지문          | 요청 본문의 **SHA-256** 해시                              |
| 신규               | `in_flight`로 선점 후 실행, 완료 시 응답 본문까지 저장    |
| 완료된 키 재사용   | 저장된 응답을 그대로 반환                                 |
| 진행 중 재요청     | `409 REQUEST_IN_FLIGHT`                                   |
| 오래된 진행 중     | 리스 인수 후 상태머신 결정론적 재개                       |
| **키 재사용 충돌** | 같은 키에 다른 본문 → `422 IDEMPOTENCY_KEY_REUSED`        |

온체인에도 대응물이 있다 — `ChakExchange.usedRef` (§4.3).

### 8.3 실시간 규격 — Server-Sent Events

| 항목        | 규격                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------ |
| 프로토콜    | **SSE** (`text/event-stream`), WebSocket 미사용                                                  |
| 채널        | `GET /me/feed` · `/merchant/feed` · `/admin/feed` · `/admin/activity-feed`                       |
| 재연결 복원 | **`Last-Event-ID`** — 끊긴 지점부터 다시 받는다                                                  |
| keepalive   | **15초** 주기 코멘트(`:ka`) — 프록시 타임아웃 방지                                               |
| 응답 헤더   | `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`       |
| CORS        | SSE는 `reply.raw.writeHead`로 직접 쓰므로 CORS 헤더를 **직접** 얹는다 (`realtime/sseHeaders.ts`) |
| 팬아웃      | `outbox` 테이블 → 인메모리 팬아웃                                                                |

**이벤트 타입** (`SseEvent`)

`payment.preconfirmed` · `payment.completed` · `cancel.requested` ·
`cancel.resolved` · `charge.completed` · `redemption.completed` ·
`withdrawal.completed`

### 8.4 엔드포인트 목록 (43개)

| 그룹             | 엔드포인트                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 게이트           | `POST /auth/signin` · `GET /auth/session`                                                                                                                                       |
| 페르소나         | `GET /personas` · `POST /personas` · `GET /personas/:id/provisioning` · `POST /auth/login`                                                                                      |
| 사용자           | `GET /me` · `GET /me/balance` · `GET /me/history` · `POST /me/onramp` · `GET /me/feed`⚡                                                                                        |
| 충전             | `GET /charges/preview` · `POST /charges` · `GET /charges/:id`                                                                                                                   |
| QR · 결제        | `GET /merchant/qr` · `GET /payments/preview` · `POST /payments` · `GET /payments/:id`                                                                                           |
| 정산 · 출금      | `GET /merchant/summary` · `POST /redemptions` · `POST /merchant/withdrawals` · `POST /merchant/payouts` · `GET /merchant/feed`⚡                                                |
| 취소             | `POST /refund-requests` · `GET /refund-requests/:id/status` · `GET /merchant/refund-approvals` · `POST /merchant/refund-approvals/:id`                                          |
| 운영 — 조회      | `GET /admin/metrics` · `GET /admin/events` · `GET /admin/snapshot` · `GET /admin/report` · `GET /admin/feed`⚡ · `GET /admin/activity-feed`⚡                                   |
| 운영 — 감사      | `GET /admin/audit` · `GET /admin/audit/reads`                                                                                                                                   |
| 운영 — 명부·조작 | `POST /admin/kyc` · `POST /admin/merchants` · `PATCH /admin/merchants` · `POST /admin/freeze` · `POST /admin/force-recover` · `POST /admin/subsidy/fund` · `POST /admin/onramp` |
| 헬스             | `GET /health` (무인증)                                                                                                                                                          |

⚡ = SSE 스트림

### 8.5 상태 규격 — 엔티티별 상태머신

| 엔티티            | 상태 열                                                                                             | 종결 상태                                 |
| ----------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `charges`         | `created → chain_submitted → chain_confirmed → shield_submitted → completed` / `failed`             | `completed` `failed`                      |
| `payments`        | `created → pb_submitted → preconfirmed → completed` / `failed`                                      | `completed` `failed`                      |
| `redemptions`     | `created → unshield_submitted → unshielded → redeem_submitted → completed` / `failed`               | `completed` `failed`                      |
| `withdrawals`     | `created → submitted → completed` / `failed`                                                        | `completed` `failed`                      |
| `cancel_requests` | `pending_approval → approved → executing → post_shield → completed` / `rejected` `expired` `failed` | `completed` `rejected` `expired` `failed` |

**취소 분기 4상태 (S1~S4)** — 자금이 실행 시점에 어디 있는지로 처리 방식이 갈린다.

| 상태 | 자금 소재                  | 처리                                   | 온체인 호출 |
| ---- | -------------------------- | -------------------------------------- | ----------- |
| S1   | 가맹점 풀 계정 (LCT 은닉)  | 풀 내부 은닉 역전송                    | 없음        |
| S2   | 가맹점 정산지갑 (LCT 공개) | `cancelBeforeRedeem` → 사용자 재shield | 2 tx        |
| S3   | 가맹점 정산지갑 (mKRW)     | `cancelAfterRedeem` → 사용자 재shield  | 2 tx        |
| S4   | 가맹점 개인지갑 (mKRW)     | **처리 불가** → `failed`, 직접 협의    | 없음        |

분기 판정은 **요청 시점이 아니라 실행 시점**에 하고, revert 시 1회 자동 재분기한다
(설계 결정 D6).

### 8.6 클라이언트 규격 — PWA

| 항목       | 규격                                                                                    |
| ---------- | --------------------------------------------------------------------------------------- |
| 매니페스트 | **W3C Web App Manifest** — `display: standalone`, `lang: ko`, `categories: ["finance"]` |
| 아이콘     | 192·512 PNG + maskable 512                                                              |
| 바로가기   | 사용자 앱 / 가맹점 앱 / 운영자 콘솔                                                     |
| 서비스워커 | 앱 셸 캐시                                                                              |
| 라우트     | `/` (역할 선택) · `/user` · `/merchant` · `/admin`                                      |
| API 호출   | 항상 **같은 오리진의 `/api`** — 기기별 설정 없이 휴대폰에서 열린다                      |

---

## 9. 키 · 암호 규격

| 용도                | 규격                              | 파라미터                                             |
| ------------------- | --------------------------------- | ---------------------------------------------------- |
| 니모닉              | **BIP-39**                        | 데브넷은 공개 테스트 니모닉 (운영 전환 시 교체 필요) |
| 키 파생             | **BIP-32 / BIP-44**               | `m/44'/60'/0'/0/{index}` — index가 곧 지갑 식별자    |
| 개인키 저장         | **AES-256-GCM** (NIST SP 800-38D) | IV 12바이트 랜덤, 인증 태그 포함, 봉투 `version: 1`  |
| PB 복구 니모닉 저장 | AES-256-GCM (같은 마스터키)       | `pb_accounts` 테이블                                 |
| 마스터키            | 32바이트 (64 hex) 환경변수        | `KEYSTORE_MASTER_KEY` — 길이 검증 후 부팅            |
| QR 서명             | **HMAC-SHA256**                   | `QR_HMAC_SECRET`, hex 출력, 상수시간 비교 (§7.3)     |
| 비밀번호            | **scrypt** (RFC 7914)             | `N=16384, r=8, p=1`, salt 16B, key 64B               |
| 세션 토큰           | **JWT HS256** (RFC 7519)          | 게이트 7일 / 페르소나 12시간                         |
| 트랜잭션 서명       | **secp256k1 ECDSA** + EIP-155     | viem                                                 |
| 타입 서명           | **EIP-712**                       | permit, PB 감사자 인증 (§3.2)                        |

**지갑 4종** — 사용자는 개인지갑(mKRW)·지자체지갑(LCT), 가맹점은 개인지갑·정산지갑을
갖는다. 파생 인덱스는 사용자 10번대, 가맹점 20번대로 배정되며 런타임 생성 계정은
28부터 이어진다.

> 데브넷 니모닉은 공개된 테스트 값이므로 키 자체에는 가치가 없다. 그럼에도 모든 키를
> 키스토어에 통과시키는 이유는, 운영 전환 시 **니모닉 교체 + KMS**로 갈아끼우는
> 경로를 미리 실행해 두기 위해서다.

---

## 10. 데이터 표현 규격

| 항목           | 규격                                                                                |
| -------------- | ----------------------------------------------------------------------------------- |
| 금액           | **원 단위 정수**. 내부 `bigint`, JSON에서는 **문자열**로 직렬화 (정밀도 손실 방지)  |
| 엔티티 식별자  | **UUID v4** (RFC 4122). 경로 파라미터도 UUID로 검증 — 잘못된 ID는 400, 500이 아니다 |
| 주소           | `0x` + 40 hex, 정규식 검증 후 체인 계층에 전달                                      |
| 시각           | **ISO 8601 / RFC 3339** UTC 문자열, DB는 `timestamptz`                              |
| 이진 데이터    | hex(서명·해시) 또는 **base64url**(QR 페이로드, RFC 4648 §5)                         |
| 할인율         | **bps** (basis point). `1000` = 10%, 분모 `10000`                                   |
| 지역·업종 코드 | `uint16` (예: 지역 `11110`). 명부에 기록되나 전송 훅에서 강제하지 않음              |
| 언어           | 화면·에러 문구 전량 한국어. `lang: ko`                                              |
| 통화           | KRW 단일. 통화 코드 필드 없음 (§7.9의 EMVCo 대비 차이)                              |

---

## 11. 프라이버시 규격 — Privacy Boost

### 11.1 접점 5곳과 공개 범위

| 접점               | 언제                       | 무엇이 공개되는가                      |
| ------------------ | -------------------------- | -------------------------------------- |
| `shield` (예치)    | 충전 2단계, 취소 후 재예치 | 입금 **사실과 금액** 공개              |
| `send` (은닉 전송) | 결제, 정산 전 취소(S1)     | **완전 은닉** — 상대·금액·잔액         |
| `unshield` (인출)  | 정산 1단계, S2 취소 준비   | 출금 **사실과 금액** 공개, LCT 훅 통과 |
| `balanceOf`        | 잔액 조회                  | 소유자·감사자만                        |
| `audit`            | 운영자 콘솔 감사 뷰        | 등록된 감사자만, 열람 기록 남김        |

인터페이스는 `packages/privacy/src/port.ts`의 `PrivacyPort` 하나로 격리된다 —
PB 구현 세부가 도메인·라우트·프런트로 새지 않는다 (설계 결정 D8).

### 11.2 프로파일 2종

| 프로파일 | 어댑터            | 동작                                                                                       |
| -------- | ----------------- | ------------------------------------------------------------------------------------------ |
| Mock     | `MockPrivacyPort` | `shield`/`unshield`는 실제 LCT 이동, `send`는 Postgres 내부 기장                           |
| PB       | `PbPrivacyPort`   | 실제 SDK · 인덱서 · relay · pool · AuditGateway (`@sunnyside-io/privacy-boost 1.1.0-rc.6`) |

- `PRIVACY_ADAPTER=pb` 부팅은 PB 서버의 chain/pool과 LCT의 `privacyPool`·
  `privacyRelayer` 배선을 교차 검증하고, **불일치하면 Mock으로 fallback하지 않고
  실패한다**(fail-closed).
- Mock의 내부 `send`는 ERC-20 `_update`를 거치지 않으므로, API의 `PolicyPrivacyPort`가
  매 전송 직전 pause·양쪽 freeze·사용자 KYC·가맹점 active를 **체인에서 읽어** 같은
  정책을 강제한다.
- 예치는 사용자 EOA가 아니라 **PB 릴레이어(idx4)가 제출**한다. 토큰을 들고 있는
  주소가 직접 예치를 제출해야 하는 PB 구조와 sender 허용 목록 제약을 동시에
  만족시키는 유일한 배치다 (§3.3 #2).

### 11.3 감사 규격

| 항목          | Mock 프로파일                                                     | PB 프로파일                                 |
| ------------- | ----------------------------------------------------------------- | ------------------------------------------- |
| 열람 권한     | 운영자 세션                                                       | **AuditGateway 등록 감사자** + EIP-712 서명 |
| 반환 단위     | DB 기장                                                           | **note 단위** (거래 단위가 아님)            |
| 열람 기록     | `LocalCurrencyToken.logAuditRead` **온체인** + `audit_reads` 미러 | PB AuditGateway 기록                        |
| 온체인 이벤트 | `AuditReadLogged(auditor, target, from, to, resultDigest)`        | —                                           |

**note 단위라는 것의 의미** — 11,000원 전송 한 건이 보낸 쪽 장부에서는 쓴 노트
10,000 + 9,000과 거스름 8,000의 세 줄로, 받는 쪽 장부에서는 11,000 한 줄로 보인다.
그래서 `PbEntry.viewer`(어느 계정 장부에서 읽었는지)를 함께 싣고, `domain/auditFold`가
(사건을 낸 계정, 초 단위 시각)으로 묶어 한 줄로 세운다.

**접기 규칙의 원칙**: 모양이 애매하면 접지 않는다. 잘못 접혀 사라진 결제는 감사자가
의심할 길조차 없으므로, 줄이 하나 더 서는 쪽이 낫다.

> Mock 프로파일의 결과를 **실제 viewing-key 복호화라고 표현하지 않는다.**

### 11.4 지연 규격

| 단계           | 목표      | 정의                                             |
| -------------- | --------- | ------------------------------------------------ |
| `preconfirmed` | **< 1초** | PB 릴레이의 수락 응답 시점 (mempool/시퀀서 수락) |
| `completed`    | 3~4초     | 1초 블록 × 3~4블록. 영수증 확정 = 정산 확정      |

실측 p50/p95/p99를 `/admin/metrics`에 상시 노출한다. 데브넷 블록 타임이 1초이므로
블록 포함만으로는 1초 미만을 보장할 수 없다는 점을 정의에 명시했다.

---

## 12. 배포 · 빌드 규격

### 12.1 배포 주소 (toss-0 데브넷, PB 프로파일)

| 컨트랙트                     | 주소                                         |
| ---------------------------- | -------------------------------------------- |
| KRWMock (mKRW)               | `0x33E45b187da34826aBCEDA1039231Be46f1b05Af` |
| KYCRegistry                  | `0x0c626FC4A447b01554518550e30600136864640B` |
| MerchantRegistry             | `0xA21DDc1f17dF41589BC6A5209292AED2dF61Cc94` |
| **LocalCurrencyToken (LCT)** | `0x2A590C461Db46bca129E8dBe5C3998A8fF402e76` |
| SubsidyTreasury              | `0x158d291D8b47F056751cfF47d1eEcd19FDF9B6f8` |
| ChakExchange                 | `0x2F54D1563963fC04770E85AF819c89Dc807f6a06` |

**배포 순서는 배선 의존 관계로 고정**된다 (`script/Deploy.s.sol`).
명부 3종 → LCT → SubsidyTreasury → ChakExchange → 배선. `krw.setCollateralPolicy`는
**한 번만** 호출 가능하다.

### 12.2 PB 스테이징 연동 대상

| 대상          | 주소                                         |
| ------------- | -------------------------------------------- |
| 서버          | `https://toss.sf-stg.privacyboost.io`        |
| pool          | `0xCB71956b5953Ce38E35a0Df64f213de5bC853166` |
| relay         | `0xCF6D2925b2022C69B9491B2De6986876DF3064F1` |
| auditGateway  | `0x629e9EE758C0E4BE567Af143FCCC0df383Cd59A8` |
| tokenRegistry | `0x9845EDeEED85882796662b2606f55C0AEE3Df260` |
| authRegistry  | `0xeb036431068C5B76169EB9E748359F4BdfD761ae` |

LCT는 PB TokenRegistry에 **tokenId `2`** 로 등록되어 있다.

### 12.3 빌드 · 툴체인 규격

| 영역          | 규격                                                                               |
| ------------- | ---------------------------------------------------------------------------------- |
| Solidity      | **0.8.28**, optimizer on (`runs = 200`), Foundry                                   |
| 라이브러리    | **OpenZeppelin Contracts 5.1.0** (v5의 단일 `_update` 훅이 설계 전제)              |
| 퍼즈/불변식   | fuzz `runs=256`, invariant `runs=1000 × depth=50`                                  |
| 백엔드        | **Node 22**, TypeScript 5.7, Fastify 5, viem 2.x, `pg`, **Postgres 16**, zod, pino |
| 프런트        | Vite 6, **React 19**, 공유 CSS 디자인 시스템, Playwright                           |
| 패키지        | pnpm 10 workspace 모노레포                                                         |
| 컨트랙트 규모 | 6개 컨트랙트 · 668줄 · Foundry 테스트 86개                                         |

### 12.4 CI 검증 범위

| 잡           | 확인 항목                                                            |
| ------------ | -------------------------------------------------------------------- |
| `typescript` | 타입 검사 · 단위 테스트 · 웹 빌드 · 포맷                             |
| `web`        | Playwright (Chromium + WebKit). API를 전부 가로채므로 DB·체인 불필요 |
| `contracts`  | `forge fmt --check` · `forge build --sizes` · `forge test`           |

DB·체인이 필요한 검증(`pnpm e2e`, `pnpm contracts:verify-policy`)은 CI가 아니라
시연 환경에서 사람이 돌린다.

---

## 13. 준수 요약과 의도적 이탈

### 13.1 규격 그대로 쓴 것

EIP-20 · EIP-2612 · EIP-712 · ERC-5267 · ERC-6093 · ERC-165 · EIP-1559 · EIP-155 ·
BIP-32/39/44 · AES-256-GCM · HMAC-SHA256 · scrypt · JWT HS256 · base64url ·
ISO 8601 · UUID v4 · SSE · Web App Manifest

### 13.2 의도적 이탈 — 근거와 전환 시 조치

| #   | 이탈                                          | 근거                                                                                      | 실서비스 전환 시                                                            |
| --- | --------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 1   | **LCT 전송 정책 훅** — 임의 주소 간 전송 불가 | 지역화폐의 사용처 제한이 요구사항(I2). 풀에 숨어도 못 빠져나감                            | 유지. 다만 외부 지갑·거래소 연동은 **구조적으로 불가**함을 명시             |
| 2   | **mKRW 담보 입금 제한**                       | `담보 == 발행량` 등호 유지 (목업 토큰이라 가능)                                           | 실 스테이블코인에는 불가 → **`담보 >= 발행량`으로 약화** + 잔여분 회수 경로 |
| 3   | **`decimals = 0`**                            | 1코인 = 1원. 부동소수·라운딩 오차 제거                                                    | 실 스테이블코인(6/18자리)과 **스케일 변환 계층** 필요                       |
| 4   | **QR 여백 1모듈** (ISO 권고 4모듈)            | 화면 표시 전용이므로 문제 없음                                                            | **인쇄물 배포 시 4모듈로 상향**                                             |
| 5   | **EMVCo MPM 미채택**                          | 가설 검증 대상이 아니고, TLV에는 서명 필드가 없음                                         | §7.9의 4단계 작업                                                           |
| 6   | **정적 QR 이중 결제 방어가 1겹**              | 반복 결제가 정상 동작이라 nonce를 붙일 수 없음                                            | POS 연동 시 동적 QR 우선. 정적은 소액 한도와 병행                           |
| 7   | **릴레이어 전용 제출 (사용자 tx 없음)**       | 시퀀서 sender 허용 목록. 커스터디 모델에서 기능 손실 없음                                 | 비커스터디로 가면 사용자 서명·가스 모델 재설계 필요                         |
| 8   | **온체인 승인 서명 미검증** (취소 진입점)     | 결제가 은닉되어 컨트랙트가 금액을 알 수 없음. 백엔드 상태머신이 가맹점 승인 이벤트를 확인 | 가맹점 승인 서명을 온체인 검증으로 올리는 것이 다음 단계                    |
| 9   | **비용 모델에 L1 데이터 수수료 미반영**       | 데브넷에서 측정 가능한 값은 `gasUsed`뿐                                                   | L1 수수료 항 추가 후 재산출                                                 |
| 10  | **공개 테스트 니모닉 사용**                   | 데브넷 계정이 이 니모닉에만 자금·허용 목록을 가짐                                         | 니모닉 교체 + **KMS/HSM** 전환 (키스토어 경로는 이미 구현됨)                |
| 11  | **실명확인·은행 온램프 목업**                 | PoC 범위 밖                                                                               | KYC 사업자·오픈뱅킹 연동                                                    |

### 13.3 규격 준수를 검증하는 것

| 검증                        | 무엇을 확인하나                                       |
| --------------------------- | ----------------------------------------------------- |
| `contracts/test/unit/`      | 충전 분해 · 정산 · 취소 4분기 · 명부 · 권한 경계      |
| `contracts/test/policy/`    | 전송 훅 — 막히는 경로와 허용되는 경로를 1:1로         |
| `contracts/test/invariant/` | I1을 퍼즈(1000×50)와 결정론 시나리오 양쪽에서         |
| `script/VerifyPolicy.s.sol` | **살아 있는 데브넷 상태**에 대고 같은 시나리오를 다시 |
| `apps/api` 단위 테스트      | 감사 접기 · 지급 한도 · 권한 · SSE 헤더 · 카오스      |
| Playwright                  | 역할별 화면 셸 (Chromium + WebKit)                    |
| `pnpm e2e`                  | 충전 → 결제 → 취소 → 정산 전 구간                     |

> `foundry.toml`이 `fail_on_revert = false`이고 Handler가 호출을 `try/catch`로
> 감싸므로, 퍼즈 출력의 "Reverts: 0"은 성질이 아니라 그렇게 세도록 만든 결과다.
> 실제 보장은 매 단계 뒤에 I1을 단언하는 결정론 테스트가 준다.

---

## 14. 부록 A — 참조 규격

| 규격                         | 출처                                                           |
| ---------------------------- | -------------------------------------------------------------- |
| EIP-20 (ERC-20)              | https://eips.ethereum.org/EIPS/eip-20                          |
| EIP-2612 (permit)            | https://eips.ethereum.org/EIPS/eip-2612                        |
| EIP-712 (typed data)         | https://eips.ethereum.org/EIPS/eip-712                         |
| ERC-5267 (eip712Domain)      | https://eips.ethereum.org/EIPS/eip-5267                        |
| ERC-6093 (token errors)      | https://eips.ethereum.org/EIPS/eip-6093                        |
| ERC-165                      | https://eips.ethereum.org/EIPS/eip-165                         |
| EIP-1559                     | https://eips.ethereum.org/EIPS/eip-1559                        |
| EIP-155                      | https://eips.ethereum.org/EIPS/eip-155                         |
| BIP-32 / 39 / 44             | https://github.com/bitcoin/bips                                |
| ISO/IEC 18004 (QR Code)      | ISO 표준 (유료)                                                |
| RFC 2104 (HMAC)              | https://www.rfc-editor.org/rfc/rfc2104                         |
| RFC 4648 §5 (base64url)      | https://www.rfc-editor.org/rfc/rfc4648#section-5               |
| RFC 7914 (scrypt)            | https://www.rfc-editor.org/rfc/rfc7914                         |
| RFC 7519 (JWT)               | https://www.rfc-editor.org/rfc/rfc7519                         |
| RFC 4122 (UUID)              | https://www.rfc-editor.org/rfc/rfc4122                         |
| Server-Sent Events           | https://html.spec.whatwg.org/multipage/server-sent-events.html |
| Web App Manifest             | https://www.w3.org/TR/appmanifest/                             |
| Barcode Detection API        | https://wicg.github.io/shape-detection-api/                    |
| Media Capture and Streams    | https://www.w3.org/TR/mediacapture-streams/                    |
| OpenZeppelin Contracts 5.1.0 | https://docs.openzeppelin.com/contracts/5.x/                   |
| EMVCo QR Code (MPM)          | https://www.emvco.com/emv-technologies/qrcodes/ (미채택, §7.9) |

## 15. 부록 B — 이 문서와 코드의 대응

| 절             | 코드                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------- |
| §2 토큰        | `contracts/src/{KRWMock,LocalCurrencyToken}.sol`                                              |
| §2.6 불변식    | `contracts/src/ChakExchange.sol`, `contracts/test/invariant/`                                 |
| §3 승인·서명   | `apps/api/src/domain/provisioning.ts:230-310`                                                 |
| §4 에러        | `packages/shared/src/types.ts`, `contracts/script/VerifyPolicy.s.sol`                         |
| §5 권한        | 각 컨트랙트 상단 role 상수                                                                    |
| §6 트랜잭션    | `apps/api/src/chain/txQueue.ts`                                                               |
| **§7 QR**      | `apps/api/src/qr.ts` · `packages/ui/src/QrScanner.tsx` · `packages/ui/src/components.tsx:494` |
| §8.1 인증      | `apps/api/src/lib/{gate,auth,authz}.ts`                                                       |
| §8.2 멱등성    | `apps/api/src/lib/idempotency.ts`                                                             |
| §8.3 SSE       | `apps/api/src/realtime/{sse,sseHeaders,activity}.ts`                                          |
| §8.5 상태머신  | `packages/shared/src/types.ts`, `apps/api/src/lib/machine.ts`                                 |
| §9 키·암호     | `apps/api/src/chain/keystore.ts`                                                              |
| §11 프라이버시 | `packages/privacy/src/port.ts` · `apps/api/src/privacy/{mock,pb}.ts`                          |
| §12 배포       | `contracts/script/Deploy.s.sol` · `docs/devnet-pb-deployment.md`                              |

코드 주석은 명세 절을 직접 인용한다(`spec §4.1` 형태, 31개 파일 51곳). 요구사항에서
구현으로, 또 그 반대로 짚어 갈 수 있다.
