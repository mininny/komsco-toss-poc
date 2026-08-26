# 규격 정의서

이 PoC가 쓴 규격을 **같은 구조를 직접 만들 사람이 필요로 하는 만큼만** 적었다.
ERC-20 · EIP-712 · EIP-1559 · EIP-155 · QR 다섯 가지다.

설계 근거는 기술계획서, 구현 전반은 [`implementation-spec.md`](implementation-spec.md)에 있다.
프라이버시(Privacy Boost)·감사·운영 콘솔·비용 모델은 이 문서의 범위가 아니다.

| 규격                | 어디에                        | 절  |
| ------------------- | ----------------------------- | --- |
| **EIP-20 (ERC-20)** | mKRW, LCT 두 토큰             | §1  |
| **EIP-712**         | 승인 서명 (EIP-2612 `permit`) | §2  |
| **EIP-1559**        | 모든 온체인 트랜잭션 제출     | §3  |
| **EIP-155**         | 서명 재생 방지                | §4  |
| **QR**              | 결제 QR 발급·인코딩·서버 검증 | §5  |

---

## 1. ERC-20 (EIP-20)

토큰이 둘이다. **mKRW**는 담보로 쓰는 원화 스테이블코인 목업이고, **LCT**는 사용처가
제한된 지역사랑상품권이다. 둘 다 OpenZeppelin Contracts 5.1.0의 `ERC20`을 상속한다.

### 1.1 제원

| 항목         | mKRW                                    | LCT                                    |
| ------------ | --------------------------------------- | -------------------------------------- |
| 파일         | `contracts/src/KRWMock.sol`             | `contracts/src/LocalCurrencyToken.sol` |
| `name()`     | `Mock KRW Stablecoin`                   | `Local Currency Token`                 |
| `symbol()`   | `mKRW`                                  | `LCT`                                  |
| `decimals()` | **0**                                   | **0**                                  |
| 상속         | `ERC20`, `ERC20Permit`, `AccessControl` | 동일                                   |
| 발행         | `OPERATOR_ROLE` (`mint`)                | `EXCHANGE_ROLE` (`mint`)               |
| 소각         | `OPERATOR_ROLE` (`burnFrom`)            | `EXCHANGE_ROLE` (`burn`)               |
| 전송 제한    | 없음 (담보 입금 제한만, §1.5)           | **모든 전송이 정책 훅 통과** (§1.4)    |

### 1.2 표준 인터페이스

둘 다 ERC-20 표면을 전부 제공한다. 별도 구현 없이 OZ의 것을 그대로 쓴다.

| 항목                                  | 비고                                     |
| ------------------------------------- | ---------------------------------------- |
| `totalSupply` `balanceOf` `allowance` | 표준 그대로                              |
| `transfer` `transferFrom` `approve`   | LCT는 정책 훅에서 revert 가능 (§1.4)     |
| `Transfer` `Approval` 이벤트          | 표준 그대로                              |
| `name` `symbol` `decimals`            | 선택 메타데이터. `decimals`는 0          |
| `permit` `nonces` `DOMAIN_SEPARATOR`  | EIP-2612 (§2)                            |
| `eip712Domain()`                      | ERC-5267. 서명 전 도메인 조회에 사용     |
| ERC-6093 커스텀 에러                  | `ERC20InsufficientBalance` 등 OZ v5 기본 |

> `approve` 트랜잭션은 실제로 쓰지 않는다. 표면은 표준대로 있으나 운영 경로는
> `permit`이다 — 이유는 §2.1.

### 1.3 `decimals = 0`

**1코인 = 1원**으로 고정했다. ERC-20에서 `decimals`는 선택 메타데이터이고 0도 적법하다.

- 스케일링이 없으므로 반올림 규칙 불일치나 부동소수 오차가 생기지 않는다. 금액은
  컨트랙트·백엔드·프론트 전 구간에서 정수다.
- 할인 분해도 정수 연산으로 못 박았다. 컨트랙트 `previewCharge`와 프론트
  `splitCharge`가 **같은 식**을 쓴다 — 보조금은 내림, 잔여 1원은 사용자 부담.

  ```
  subsidyAmount = gross × discountRateBps / 10000   (내림)
  payerAmount   = gross − subsidyAmount
  ```

> **직접 구현할 때 주의.** 실제 스테이블코인은 보통 6자리(USDC 계열) 또는 18자리다.
> 그런 토큰을 담보로 쓰면 **스케일 변환 계층이 필요**하고, 18자리를 가정하는 외부
> 지갑 UI는 이 토큰의 금액을 잘못 표시한다.

### 1.4 LCT 전송 정책 훅 — 이 시스템의 핵심

지역화폐는 아무에게나 보낼 수 있으면 안 된다. OZ v5는 발행·소각·전송이 모두
`_update` 하나를 지나므로, 여기서 양쪽 당사자를 검사하면 **백엔드를 우회해 직접
트랜잭션을 넣어도 똑같이 막힌다.**

```solidity
function _update(address from, address to, uint256 value) internal override {
    if (_forcing) { super._update(from, to, value); return; }   // 강제 회수 경로
    if (paused) revert TokenPaused();
    if (from != address(0)) _checkParty(from);   // from == 0 은 mint
    if (to   != address(0)) _checkParty(to);     // to   == 0 은 burn
    super._update(from, to, value);
}
```

**허용되는 상대 5종** — 그 외는 전부 `TransferNotAllowed(account)`로 revert한다.

| 대상                 | 판정                                 |
| -------------------- | ------------------------------------ |
| KYC 유효 사용자 지갑 | `KYCRegistry.isValid(account)`       |
| 활성 가맹점 지갑     | `MerchantRegistry.isActive(account)` |
| 프라이버시 풀        | `privacyPool` 주소 일치              |
| 프라이버시 릴레이어  | `privacyRelayer` 주소 일치           |
| Exchange (금고)      | `exchange` 주소 일치                 |

추가로 `frozen[account]`면 `AccountFrozen`, `paused`면 `TokenPaused`다.

**부속 표면**

| 함수                                      | 용도                                                                |
| ----------------------------------------- | ------------------------------------------------------------------- |
| `canTransfer(from, to) → bool`            | 훅 프리플라이트. 백엔드·프론트가 실패를 미리 잡는다                 |
| `freeze` / `unfreeze(address)`            | 계정 동결 (`OPERATOR_ROLE`)                                         |
| `pause(bool)`                             | 전체 정지 (`OPERATOR_ROLE`)                                         |
| `forceTransfer(from, to, amount, reason)` | 강제 회수. **`from`이 동결 상태**이고 **`to`가 정책 통과**여야 실행 |

`forceTransfer`조차 목적지 검사를 통과해야 한다 — 운영자 권한으로도 정책 밖 주소로
LCT를 보낼 수 없다.

> **직접 구현할 때 주의.** 이 훅이 있는 한 LCT는 **ERC-20 인터페이스를 완전히
> 구현하지만 임의의 두 주소 간 전송이 성공하지 않는다.** 외부 지갑·DEX·거래소는 이
> 토큰을 정상적으로 다룰 수 없다. 사고가 아니라 목표다 — 사용처 제한이 요구사항이면
> 이 대가를 받아들이는 것이고, 아니면 훅을 걷어내야 한다.

### 1.5 mKRW 담보 입금 제한

금고(Exchange) 주소로 들어오는 입금을 Exchange 자신과 SubsidyTreasury의 호출로
제한한다 (`KRWMock.sol:64`). 목적은 `담보 == 발행량` 등호 유지다.

```solidity
function _update(address from, address to, uint256 value) internal override {
    if (collateralVault != address(0) && to == collateralVault
        && _msgSender() != collateralVault && _msgSender() != subsidyTreasury) {
        revert UnauthorizedCollateralDeposit(_msgSender());
    }
    super._update(from, to, value);
}
```

> **직접 구현할 때 주의.** 표준 ERC-20이라면 누구든 금고에 1원을 보내 등호를 깰 수
> 있다. 이 제한은 **목업 토큰이라 가능한 것**이고, 실제 스테이블코인에는 걸 수 없다.
> 그때는 불변식을 `담보 >= 발행량`으로 약화하거나 잔여분 회수 경로를 따로 둔다.

### 1.6 담보 불변식

`mKRW.balanceOf(Exchange) == LCT.totalSupply()`

금고의 진입점 네 개가 전부 양변을 같은 양만큼 움직인다. 배포 직후 `0 == 0`에서
시작하므로 등호가 유지된다.

| 연산                         | 담보                                   | 발행량                |
| ---------------------------- | -------------------------------------- | --------------------- |
| `charge(gross)`              | `+payerAmount +subsidyAmount = +gross` | `+gross`              |
| `redeem(amount)`             | `−amount`                              | `−amount`             |
| `cancelBeforeRedeem(amount)` | `0`                                    | `−amount +amount = 0` |
| `cancelAfterRedeem(amount)`  | `+amount`                              | `+amount`             |

---

## 2. EIP-712 — 타입 서명 (EIP-2612 `permit`)

### 2.1 왜 `approve`가 아니라 `permit`인가

이 데브넷의 시퀀서는 **허용 목록에 있는 주소만 트랜잭션을 제출**할 수 있다. 실측으로
게이팅 성격을 확정했다.

| 테스트                                                  | 결과      |
| ------------------------------------------------------- | --------- |
| 허용 목록 밖 주소가 직접 제출                           | 거부      |
| 릴레이어가 제출, `owner`가 허용 목록 밖인 `permit` 18건 | 전건 성공 |
| 릴레이어가 제출, 양쪽 당사자가 허용 목록 밖인 `charge`  | 성공      |

**시퀀서는 발신자(sender)만 게이팅한다.** 허용 목록 밖 주소도 토큰을 보유하고 자신을
대상으로 한 이동을 받을 수 있다.

그래서 모든 승인을 EIP-2612 `permit`으로 처리한다. **백엔드가 지갑 키로 오프체인
서명을 만들고 릴레이어가 제출**하므로, 지갑마다 가스를 넣어 주는 절차가 통째로
사라진다. 커스터디 모델에서는 기능 손실이 없다.

> 허용 목록 제약이 없는 환경이라도 이 구조는 유효하다. 사용자에게 가스를 쥐여 주지
> 않아도 되는 것이 그 자체로 이득이기 때문이다.

### 2.2 도메인 — 하드코딩하지 않는다

서명 직전 토큰 컨트랙트의 **`eip712Domain()` (ERC-5267)** 을 읽어 채운다. 이름이나
버전을 상수로 박아 두면 컨트랙트가 바뀌었을 때 서명이 조용히 깨진다.

| 필드                | 값                                  |
| ------------------- | ----------------------------------- |
| `name`              | `eip712Domain()[1]`                 |
| `version`           | `eip712Domain()[2]` (OZ 기본 `"1"`) |
| `chainId`           | `eip712Domain()[3]`                 |
| `verifyingContract` | `eip712Domain()[4]` (토큰 주소)     |

### 2.3 타입 구조체

EIP-2612 규격 그대로다.

```
Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)
```

| 필드       | 이 구현의 값                       |
| ---------- | ---------------------------------- |
| `owner`    | 지갑 주소 (백엔드 커스터디)        |
| `spender`  | §2.5의 네 조합                     |
| `value`    | `type(uint256).max` — 무제한 1회성 |
| `nonce`    | 토큰의 `nonces(owner)` 조회값      |
| `deadline` | 서명 시각 + **365일**              |

### 2.4 서명 → 제출 절차

`apps/api/src/domain/provisioning.ts:238` 의 `grantPermit()`이다.

1. `allowance(owner, spender)`를 읽어 **0이 아니면 그대로 종료** (재실행 안전)
2. `nonces(owner)` 조회
3. `eip712Domain()` 조회 (§2.2)
4. `account.signTypedData({ domain, types, primaryType: 'Permit', message })`
5. 서명 65바이트를 `r | s | v = 32 | 32 | 1`로 분해
6. 릴레이어가 `permit(owner, spender, value, deadline, v, r, s)` 제출

```ts
const signature = await account.signTypedData({
  domain: {
    name: domain[1],
    version: domain[2],
    chainId: Number(domain[3]),
    verifyingContract: domain[4],
  },
  types: {
    Permit: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  },
  primaryType: 'Permit',
  message: { owner: account.address, spender, value: maxUint256, nonce, deadline },
});
const r = `0x${signature.slice(2, 66)}`;
const s = `0x${signature.slice(66, 130)}`;
const v = Number.parseInt(signature.slice(130, 132), 16);
```

> `parseSignature`의 반환 모양이 viem 버전마다 달라 직접 잘랐다.

### 2.5 승인 4종

계정 준비(프로비저닝) 시 네 건의 `permit`이 나간다. **spender는 `transferFrom`을
_호출하는 주체_** 이므로 하나로 겸용할 수 없다.

| #   | 소유자                   | spender             | 토큰 | 용도                       |
| --- | ------------------------ | ------------------- | ---- | -------------------------- |
| 1   | 사용자 개인지갑          | `ChakExchange`      | mKRW | 충전                       |
| 2   | 사용자·가맹점 지자체지갑 | 프라이버시 릴레이어 | LCT  | 풀 예치 / 은닉 전송        |
| 3   | 가맹점 정산지갑          | `ChakExchange`      | mKRW | 정산 후 취소               |
| 4   | 가맹점 정산지갑          | 릴레이어 EOA        | mKRW | 출금 (정산지갑 → 개인지갑) |

`#3`은 `ChakExchange.cancelAfterRedeem`이 내부에서 `transferFrom`을 부르므로 spender가
Exchange이고, `#4`는 릴레이어가 직접 부르므로 spender가 릴레이어다. `#4`가 없으면
출금이 `ERC20InsufficientAllowance`로 실패한다.

---

## 3. EIP-1559 — 트랜잭션 제출

온체인 트랜잭션은 전부 릴레이어가 **type-2**로 제출한다.
(`apps/api/src/chain/txQueue.ts`)

### 3.1 필드

| 항목        | 처리                                                          |
| ----------- | ------------------------------------------------------------- |
| 타입        | type-2 (`maxFeePerGas`, `maxPriorityFeePerGas`)               |
| `gas`       | `estimateGas` 결과                                            |
| 수수료 산정 | `estimateFeesPerGas()`                                        |
| 수수료 캐시 | **3초**. 1초 블록에서 매 트랜잭션마다 다시 묻는 것은 낭비다   |
| 사전 검증   | 시뮬레이션(`eth_call`) · 가스 추정 · 수수료 조회를 **병렬로** |

세 호출이 서로 독립이라 병렬로 보낸다. 순차 3~4회 왕복(~1초)이 가장 느린 하나(~0.4초)로 줄어든다.

### 3.2 nonce 관리

같은 릴레이어로 두 요청이 동시에 들어오면 nonce가 충돌한다. 체인에 묻지 않고 DB에서
직렬로 발급한다.

| 항목      | 처리                                                                       |
| --------- | -------------------------------------------------------------------------- |
| 발급      | `relayer_nonces` 행을 `SELECT … FOR UPDATE`로 잠그고 증가                  |
| 부팅 시   | 체인의 실제 nonce와 재동기화                                               |
| 레인 분리 | 릴레이어 A = 충전·정산·출금, B = 취소 — 서로의 대기열을 막지 않는다        |
| 중복 방지 | `chain_txs.operation_key` UNIQUE — 재시작·중복 워커가 한 트랜잭션으로 수렴 |
| 시도 기록 | `chain_tx_attempts` (시도별 해시·원본 트랜잭션)                            |

### 3.3 재전송 (교체)

포함되지 않으면 **같은 nonce로 수수료만 올려** 다시 서명한다.

```ts
const bump = (v) => (v * 125n) / 100n + 1n; // +25%, 1 wei 여유
```

type-2면 `maxFeePerGas`·`maxPriorityFeePerGas` 둘 다, 레거시면 `gasPrice`를 올린다.
`nonce` `to` `data` `value` `gas`는 원본 그대로 두어야 교체로 인정된다.

> **직접 구현할 때 주의.** 데브넷 baseFee는 251 wei 수준이라 수수료 경쟁이 사실상
> 없다. 혼잡한 체인에서는 캐시 3초가 너무 길 수 있고, 교체 로직이 실제로 도는 것을
> 전제로 타임아웃을 잡아야 한다.

---

## 4. EIP-155 — 재생 방지

| 항목            | 값                                                         |
| --------------- | ---------------------------------------------------------- |
| chainId         | **420120181** (`0x190a8675`)                               |
| 적용            | 모든 트랜잭션 서명에 chainId 포함 (type-2는 필드로)        |
| 클라이언트 설정 | viem 체인 정의의 `id`. 환경변수 `CHAIN_ID`와 일치해야 한다 |
| 서명 도메인     | EIP-712 도메인의 `chainId`도 같은 값 (§2.2)                |

체인이 다르면 같은 서명이 통하지 않는다. **트랜잭션 서명과 `permit` 서명 양쪽이 각각
chainId로 묶여 있다** — 전자는 EIP-155로, 후자는 EIP-712 도메인으로.

부팅 시 `eth_chainId`와 설정값을 대조하고, 다르면 기동하지 않는다.

---

## 5. QR

가맹점이 제시하고 사용자가 찍는다(MPM). **서버가 발급하며 HMAC으로 서명**하므로 QR을
위조해 결제를 다른 가맹점으로 돌릴 수 없다.

구현: `apps/api/src/qr.ts` (발급·검증), `packages/shared/src/types.ts` (스키마),
`packages/ui/src/QrScanner.tsx` (판독).

### 5.1 유형 2종

| 항목     | 정적 QR               | 동적 QR                         |
| -------- | --------------------- | ------------------------------- |
| 발급     | `GET /merchant/qr`    | `GET /merchant/qr?amount=30000` |
| 금액     | 없음 — 사용자가 입력  | 페이로드에 포함                 |
| `nonce`  | 없음                  | 16바이트 난수, **1회용**        |
| 유효기간 | 없음                  | **300초**                       |
| DB 기록  | 없음                  | `qr_codes` 행 생성              |
| 재사용   | 정상 (반복 결제 전제) | 2회차 `QR_ALREADY_USED`         |
| 쓰임     | 계산대 스티커         | 금액이 정해진 1건 결제          |

### 5.2 페이로드에 무엇이 들어가는가

```json
{
  "v": 1,
  "merchantId": "c5252509-7f80-4fb7-8345-3498f7a1b0c4",
  "amount": 30000,
  "nonce": "9f2c4a17e08b3d5610fa9c2e77b41d38",
  "exp": 1755052800,
  "sig": "3b1e…(64 hex)"
}
```

| 필드         | 타입                | 필수   | 내용                                         |
| ------------ | ------------------- | ------ | -------------------------------------------- |
| `v`          | 정수 리터럴 `1`     | 필수   | 페이로드 버전. 다른 값은 파싱 거부           |
| `merchantId` | UUID v4 문자열      | 필수   | 가맹점 식별자. **이름이 아니라 ID를 싣는다** |
| `amount`     | 양의 정수           | 동적만 | 원 단위 정수(`decimals` 0). 없으면 정적 QR   |
| `nonce`      | 32자 hex (16바이트) | 동적만 | `randomBytes(16)`. `qr_codes.nonce` 기본키   |
| `exp`        | 정수 (Unix 초)      | 동적만 | 발급 + 300                                   |
| `sig`        | 64자 hex            | 필수   | HMAC-SHA256 (§5.3)                           |

가맹점 **이름을 싣지 않는 것이 의도**다. 이름은 결제 확인 화면에서 서버가 ID로
조회해 보여 준다 — QR 안의 이름은 위조 시 그대로 표시되기 때문이다.

### 5.3 서명

**정규화(canonical) 문자열** — 서명 대상 바이트를 하나로 고정한다. 키 순서 고정,
구분자 고정, 없는 값은 빈 문자열.

```
v={v}&merchantId={merchantId}&amount={amount|""}&nonce={nonce|""}&exp={exp|""}
```

| 항목      | 값                                                          |
| --------- | ----------------------------------------------------------- |
| 알고리즘  | HMAC-SHA256                                                 |
| 키        | `QR_HMAC_SECRET` — 서버에만 있고 클라이언트로 나가지 않는다 |
| 출력      | 소문자 hex 64자                                             |
| 비교      | `timingSafeEqual` (길이 선검사 후 상수시간 비교)            |
| 서명 대상 | `sig`를 제외한 전 필드                                      |

> JSON을 그대로 서명하면 키 순서나 공백이 달라졌을 때 같은 뜻의 페이로드가 다른
> 바이트가 된다. 정규화 문자열은 그것을 막는다.

### 5.4 인코딩과 스킴

```
JSON → UTF-8 → base64url(RFC 4648 §5, 패딩 없음) → "chak://pay?d=" + 값
```

| 유형    | JSON  | base64url | 최종 URI  |
| ------- | ----- | --------- | --------- |
| 동적 QR | 207자 | 276자     | **289자** |
| 정적 QR | 132자 | 176자     | **189자** |

- 커스텀 스킴이라 딥링크 등록 없이도 문자열로 붙여넣어 결제할 수 있다(데스크톱 시연).
- 검증기는 `chak://pay?d=` 접두사가 없는 순수 base64url도 받는다.

**QR 심볼** (`qrcode` 1.5 기본 설정으로 생성한 실측값)

| 항목             | 동적 QR     | 정적 QR |
| ---------------- | ----------- | ------- |
| 인코딩 모드      | Byte        | Byte    |
| 버전             | **13**      | 10      |
| 모듈             | **69 × 69** | 57 × 57 |
| 오류 정정        | M (약 15%)  | M       |
| 여백(quiet zone) | 1모듈       | 1모듈   |

base64url은 소문자를 포함하므로 QR 영숫자 모드를 쓸 수 없고 Byte 모드로 떨어진다.

> **직접 구현할 때 주의.** 여백 1모듈은 화면 표시 기준이다. **인쇄물로 배포하면
> ISO/IEC 18004 권고대로 4모듈로 올려야** 판독률이 확보된다.

### 5.5 서버 처리

#### 발급 — `GET /merchant/qr[?amount=]`

가맹점 세션에서만 호출된다. `issueQr(merchantId, amount?)`:

1. 페이로드 조립 — 동적이면 `nonce = randomBytes(16)`, `exp = now + 300`
2. 정규화 문자열 → HMAC-SHA256 → `sig`
3. 동적이면 `qr_codes`에 `INSERT (nonce, merchant_id, amount, expires_at)`
4. JSON → base64url → `chak://pay?d=…`

응답: `{ payload, raw, nonce, amount, expiresAt }`

#### 미리보기 — `GET /payments/preview?qrPayload=`

`decodeQr()`로 검증한 뒤 **가맹점 이름을 조회해 돌려준다.** QR에는 UUID만 있으므로
클라이언트가 이름을 알 방법이 없고, 사용자는 결제 전에 누구에게 얼마인지 봐야 한다.

**이 단계는 nonce를 소비하지 않는다.** 미리보기가 결제를 태우면 안 되기 때문이다.

#### 검증 — `decodeQr()` / `verifyQr()`

순서가 규격이다.

| 순서 | 검사                                  | 실패 코드         | HTTP |
| ---- | ------------------------------------- | ----------------- | ---- |
| 1    | base64url 디코드 · JSON 파싱 · 스키마 | `QR_INVALID`      | 400  |
| 2    | HMAC 서명 (`timingSafeEqual`)         | `QR_INVALID`      | 400  |
| 3    | `exp` 만료                            | `QR_EXPIRED`      | 400  |
| 4    | `nonce` 행 존재 (동적)                | `QR_INVALID`      | 400  |
| 5    | `nonce` 미사용 (동적)                 | `QR_ALREADY_USED` | 409  |
| 6    | 금액 확정 — 정적이면 사용자 입력 필수 | `QR_INVALID`      | 400  |

금액을 2단계에서 강제하지 않는 이유는 정적 QR에 금액이 없는 것이 정상이고, 확인
화면이 금액 입력 전에 **가맹점 이름을 먼저 보여야** 하기 때문이다. 사용자가 잘못된
QR을 알아채는 지점이 그 이름이다.

#### 결제 — `POST /payments`

```http
POST /payments
{ "qrPayload": "chak://pay?d=…", "amount": 30000, "idempotencyKey": "…" }
```

`amount`는 정적 QR일 때만 필요하다. 처리 순서:

1. **멱등성 키 선점** — `(caller, key)` 기본키. 같은 키의 재시도는 저장된 응답을 반환
2. `verifyQr(qrPayload, amount)` — §5.5의 6단계
3. 온체인 상태 확인 — 가맹점 활성 · 양쪽 계정 동결 여부 (**체인이 판단 근거**)
4. 잔액 확인
5. `payments` 행 생성. `qr_nonce`를 함께 기록하며, **UNIQUE 제약이 이중 스캔을 DB에서
   차단**한다 (`23505` → `QR_ALREADY_USED` 409)
6. `qr_codes.used_at` 기록
7. 전송 제출 → `preconfirmed` 응답 → `completed`는 백그라운드에서 확정

### 5.6 이중 결제 방어

| 겹  | 수단                                             | 막는 것                                   |
| --- | ------------------------------------------------ | ----------------------------------------- |
| 1   | `idempotencyKey` (모든 변경 API 필수)            | 같은 요청의 재시도 · 네트워크 재전송      |
| 2   | `qr_codes.nonce` PK + `payments.qr_nonce` UNIQUE | **다른 멱등성 키로 같은 QR을 두 번 스캔** |

> **직접 구현할 때 주의.** 정적 QR에는 nonce를 붙일 수 없다 — 반복 결제가 정상
> 동작이기 때문이다. **정적 QR의 방어는 멱등성 키 한 겹뿐이다.** POS 연동이 가능한
> 자리에서는 동적 QR을 쓰는 편이 낫다.

---

## 참조

| 규격                    | 링크                                             |
| ----------------------- | ------------------------------------------------ |
| EIP-20 (ERC-20)         | https://eips.ethereum.org/EIPS/eip-20            |
| EIP-2612 (permit)       | https://eips.ethereum.org/EIPS/eip-2612          |
| EIP-712 (typed data)    | https://eips.ethereum.org/EIPS/eip-712           |
| ERC-5267 (eip712Domain) | https://eips.ethereum.org/EIPS/eip-5267          |
| EIP-1559                | https://eips.ethereum.org/EIPS/eip-1559          |
| EIP-155                 | https://eips.ethereum.org/EIPS/eip-155           |
| RFC 2104 (HMAC)         | https://www.rfc-editor.org/rfc/rfc2104           |
| RFC 4648 §5 (base64url) | https://www.rfc-editor.org/rfc/rfc4648#section-5 |
| ISO/IEC 18004 (QR Code) | ISO 표준 (유료)                                  |

## 코드 위치

| 절             | 파일                                                   |
| -------------- | ------------------------------------------------------ |
| §1 토큰        | `contracts/src/{KRWMock,LocalCurrencyToken}.sol`       |
| §1.6 불변식    | `contracts/src/ChakExchange.sol`                       |
| §2 서명·승인   | `apps/api/src/domain/provisioning.ts:238`              |
| §3 트랜잭션    | `apps/api/src/chain/txQueue.ts`                        |
| §4 체인 설정   | `apps/api/src/{config,chain/client}.ts`                |
| §5 QR          | `apps/api/src/qr.ts` · `packages/ui/src/QrScanner.tsx` |
| §5.5 결제 처리 | `apps/api/src/domain/payment.ts:44`                    |
