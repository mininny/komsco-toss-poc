# 지역사랑상품권 토큰화 PoC — 기술 구현 명세서 (Implementation Spec)

> **문서 위치**: `docs/implementation-spec.md`
> **선행 문서**: `지역사랑상품권 QR Pay 토큰화 POC 기획서` (기획), `지역사랑상품권_토큰화_PoC_기술계획서_v2.docx` (기술 설계), `지역화폐_스테이블코인_PoC_회의록.docx` (조폐공사 협의), `devnet-setup.md` (실행 환경)
> **이 문서의 역할**: 기술계획서 v2와 현재 구현을 대조하는 명세다. 아래 표에서 `계획`과 `현재 구현`을 구분한다.
> **v2 대비 신규 결정 사항**은 §0.2에 모아두었다. 그중 일부는 조폐공사 협의가 필요하며 §16에 별도 정리했다.

> ### ⚠️ 갱신 상태
>
> 컨트랙트(§4)·취소 모델(§5)·데이터 모델(§9)·백엔드 구조(§8)는 코드와 일치한다.
> 아래 네 곳은 이후 변경을 반영하지 못했으므로 그대로 따르면 안 된다.
>
> | 절                      | 어긋난 내용                                                                                                                                       |
> | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
> | **§13 프론트엔드**      | 페르소나 선택 화면·담보 게이지·명부 관리·동결 조작·정책 차단 데모는 걷어냈다. 콘솔은 대시보드·로그·감사·리포트 4탭이다                            |
> | **§15.5 시연 스크립트** | 위 화면을 전제로 쓰여 있어 그대로 수행할 수 없다. **시연은 루트 README를 따른다**                                                                 |
> | **§10 API — 인증**      | "실명확인·비밀번호는 PoC 범위 외"는 더 이상 사실이 아니다. 데모 게이트(scrypt)가 모든 API 앞에 있고, 운영자 페르소나는 `is_admin` 계정에만 열린다 |
> | **§2.4 환경 변수**      | 일부가 빠져 있다. 전체 목록의 기준은 [`../.env.example`](../.env.example)이다                                                                     |
>
> I5·I6은 §3에 추적 대상으로 적혀 있으나 구현된 것은 I1~I4다(README의 표가 맞다).

---

## 0. 요약

### 0.1 구현 범위 한 눈에

| 레이어      | 산출물                                                                                                 | 실제 구현 / 목업                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| 체인        | OP Stack 데브넷 (`toss-0`, chainId 420120181)                                                          | 실제 (기제공)                                                           |
| 컨트랙트    | 6종 (`KRWMock` `KYCRegistry` `MerchantRegistry` `LocalCurrencyToken` `SubsidyTreasury` `ChakExchange`) | 실제 구현                                                               |
| 프라이버시  | Mock 풀 + 실제 PB SDK/풀/감사 뷰                                                                       | **Mock/PB 프로파일 완료**. 운영 TEE·프루버 배포 검증은 외부 환경 게이트 |
| 백엔드      | Fastify 단일 서비스 + Postgres, 상태머신·릴레이어·복구 스윕                                            | 실제 구현                                                               |
| 프론트      | 사용자 앱 / 가맹점 앱 / 운영자 콘솔 (웹 3종)                                                           | 실제 구현 (시연용)                                                      |
| 실명확인    | 관리자 등록으로 대체                                                                                   | 목업                                                                    |
| 은행 온램프 | `KRWMock.mint`로 대체                                                                                  | 목업                                                                    |

### 0.2 이 문서에서 새로 확정한 설계 결정

기술계획서 v2에는 없거나 모호했던 항목 중, 구현 착수 전에 반드시 확정해야 하는 것들이다.

| #       | 결정                                                                                                                                                                             | 근거                                                                                                                                                                                                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1**  | **릴레이어 전용 서명 모델**. 온체인 트랜잭션을 제출하는 EOA는 허용 목록의 10개 주소로 한정한다. 사용자·가맹점 지갑은 **토큰을 보유하기만 하고 트랜잭션을 제출하지 않는다.**      | 데브넷 시퀀서 정책이 10개 주소만 트랜잭션 제출을 허용한다 (§2.2). v2의 "지갑당 가스 지급 후 approve 트랜잭션 전송" 방식은 현재 허용 목록에서 동작하지 않는다. 커스터디 모델에서는 릴레이어 전용이 오히려 더 단순하므로, **허용 목록 확장이 가능해진 뒤에도 이 모델을 유지**한다. |
| **D2**  | 모든 토큰 승인은 **EIP-2612 `permit`** 으로 처리한다. `KRWMock`·`LocalCurrencyToken` 둘 다 `ERC20Permit`을 구현하고, 서명은 백엔드가(키 보유) 만들고 제출은 릴레이어가 한다.     | D1의 직접 귀결. 지갑별 가스 지급 절차 자체가 소멸한다.                                                                                                                                                                                                                           |
| **D11** | **데모 규모를 사용자 5인 로테이션 + 가맹점 4곳으로 고정**한다. 지갑은 데브넷 니모닉 index 10–27에서 결정론적으로 파생하고, 데모 재실행용 리셋 커맨드를 제공한다.                 | 시연 시나리오에 필요한 최소 규모. 주소가 사전에 확정되므로 허용 목록 확장 요청도 주소 목록 한 줄로 끝난다 (§2.5).                                                                                                                                                                |
| **D3**  | 취소 분기를 **4가지 자금 소재 상태(S1~S4)** 로 정밀화한다. v2의 "정산 전/후" 2분기는 "가맹점이 unshield했지만 아직 redeem 안 한 상태"를 포함하지 못한다.                         | §5.2                                                                                                                                                                                                                                                                             |
| **D4**  | **정산 전 취소(S1)는 풀 내부 은닉 역전송으로 처리**한다. 온체인 `cancelBeforeRedeem` 호출은 S2(이미 unshield된 경우)에만 사용한다.                                               | 취소를 unshield로 처리하면 취소의 존재·금액이 공개되어 프라이버시 목적이 훼손된다. 역전송은 가스도 최소다.                                                                                                                                                                       |
| **D5**  | `ChakExchange`의 취소 함수에 **`bytes32 paymentRef` + `usedRef` 맵**을 추가해 온체인 멱등성을 확보한다.                                                                          | 결제가 풀 내부에서 은닉되므로 컨트랙트는 결제 금액을 알 수 없다. 금액 수준 권한은 백엔드가 갖되, **동일 취소의 재실행만은 온체인에서 차단**한다.                                                                                                                                 |
| **D6**  | 취소 분기 판정은 **요청 시점이 아니라 실행 시점**에 하고, revert 시 **1회 자동 재분기**한다. 추가로 `pending_approval` 취소 금액만큼 정산 가능액을 소프트 홀드한다(설정 플래그). | 사용자 취소 요청과 가맹점 정산이 경합하면 분기 판정이 뒤집힌다 (§5.4).                                                                                                                                                                                                           |
| **D7**  | `ChakExchange`에 **`linkedPayer` 매핑**을 두고 `charge`에서 검증한다.                                                                                                            | 백엔드 버그로 엉뚱한 개인지갑에서 출금되는 사고를 온체인에서 차단.                                                                                                                                                                                                               |
| **D8**  | Privacy Boost는 **`PrivacyPort` 인터페이스로 격리**한다. `MockPrivacyPort`와 실제 SDK 기반 `PbPrivacyPort`를 동일 도메인 흐름에서 선택한다.                                      | Mock은 빠른 개발용이고 PB는 실제 shield/send/unshield/audit를 수행한다. `pb` 설정은 배선 불일치 시 fail-closed한다 (§7.3).                                                                                                                                                       |
| **D9**  | 비용 리포트는 **`gasUsed`(측정값) × 가정 가스가격 × 가정 ETH/KRW** 의 파라미터 모델로 산출한다.                                                                                  | 데브넷 가스는 사실상 무료(baseFee 251 wei)라 "건당 1~2원"을 직접 측정할 수 없다. 측정 가능한 것은 `gasUsed`뿐이며 이를 정직하게 명시한다 (§14.3).                                                                                                                                |
| **D10** | 담보 불변식을 `mKRW.balanceOf(Exchange) == LCT.totalSupply()` **등호**로 유지하고 모든 플로우가 이를 보존하도록 설계한다.                                                        | 4개 진입점 전부 양변을 동액 변동시킨다(§4.8 증명). 이 등호가 "대사 소멸" 가설의 온체인 증거물이다.                                                                                                                                                                               |

---

## 1. 리포지토리 구조

pnpm workspace 모노레포. 컨트랙트는 Foundry, 나머지는 TypeScript.

```
toss-poc-impl/
├─ contracts/                       # Foundry 프로젝트
│  ├─ src/
│  │  ├─ KRWMock.sol
│  │  ├─ KYCRegistry.sol
│  │  ├─ MerchantRegistry.sol
│  │  ├─ LocalCurrencyToken.sol
│  │  ├─ SubsidyTreasury.sol
│  │  ├─ ChakExchange.sol
│  │  └─ interfaces/{IKYCRegistry,IMerchantRegistry,ILCT}.sol
│  ├─ test/
│  │  ├─ unit/*.t.sol
│  │  ├─ invariant/CollateralInvariant.t.sol
│  │  └─ policy/TransferHook.t.sol      # 접근 제어 네거티브 테스트
│  ├─ script/{Deploy,Seed,VerifyPolicy}.s.sol
│  └─ foundry.toml
├─ packages/
│  ├─ shared/                       # 타입·zod 스키마·ABI·금액 유틸 (프론트/백엔드 공용)
│  └─ privacy/                      # PrivacyPort 인터페이스 + Mock 어댑터
├─ apps/
│  ├─ api/                          # Fastify 단일 서비스 + 실제 PB 어댑터
│  └─ web/                          # 단일 PWA: /user /merchant /admin
├─ infra/
│  └─ docker-compose.yml            # Postgres 16
└─ docs/
```

### 1.1 기술 스택

| 영역     | 선택                                                                   | 비고                                                   |
| -------- | ---------------------------------------------------------------------- | ------------------------------------------------------ |
| 컨트랙트 | Solidity 0.8.28, Foundry, OpenZeppelin 5.x                             | OZ v5의 `_update` 훅이 기술계획서 설계와 일치          |
| 백엔드   | Node 22, TypeScript, Fastify 5, viem 2.x, `pg`, Postgres 16, zod, pino | viem: 타입 안전 + `signTypedData`(permit)가 편함       |
| 프론트   | Vite + React 19 + 공유 CSS 디자인 시스템                               | 통합 PWA가 역할별 라우트와 반응형 모바일 프레임을 제공 |
| 실시간   | SSE (`fetch` stream + `Last-Event-ID`)                                 | 커서를 직접 저장·복원하고 WebSocket은 사용하지 않음    |
| 테스트   | Foundry(컨트랙트), Vitest(단위), Playwright(E2E 시연 시나리오)         |

---

## 2. 실행 환경

### 2.1 데브넷 실측값

2026-07-30 기준 직접 측정.

| 항목            | 값                                          |
| --------------- | ------------------------------------------- |
| RPC             | `https://toss-0.optimism.io/rpc`            |
| 익스플로러      | `https://toss-0.blockexplorer.optimism.io/` |
| chainId         | **420120181** (`0x190a8675`)                |
| 클라이언트      | `reth/v2.3.0` (OP Stack L2)                 |
| 블록 타임       | **1초** (100블록/100초 실측)                |
| 블록 가스 리밋  | 60,000,000                                  |
| baseFee         | ~251 wei                                    |
| `eth_gasPrice`  | ~1,000,251 wei (≈0.001 gwei)                |
| 가스 토큰       | ETH                                         |
| OP 프리디플로이 | 존재 (`0x42...15` 등)                       |

→ 블록 타임 1초는 기술계획서의 "확정 3~~4초"와 정합(3~~4블록). "승인 1초 미만"은 preconfirmation/flashblock 수준의 응답을 요구하므로 §7.4에서 별도로 다룬다.

### 2.2 시퀀서 허용 목록

`devnet-setup.md`에 따르면 아래 10개 주소만 트랜잭션을 제출할 수 있다. 니모닉은 `test test test test test test test test test test test junk`.

**실측 확인**: 같은 니모닉의 index 10–29 **20개 주소 전부가 10000 ETH를 보유**하고 있다 (`cast wallet address`로 파생 후 잔액 조회). 즉 **자금 제약이 아니라 시퀀서 정책 제약**이며, 잔액이 있어도 허용 목록에 없으면 트랜잭션은 거부된다. 거꾸로 말하면 **허용 목록만 확장하면 index 10–29는 가스 지급 없이 즉시 사용 가능**하다.

**이 제약이 v2 설계와 충돌하는 지점** — 기술계획서 §3의 프로비저닝 절차는

```
키 2개 생성 → 암호화 저장 → 가스 지급(approve 트랜잭션용 소액) → 1회성 approve
```

인데, 여기서 **`approve`는 지갑 소유자 EOA가 직접 제출하는 트랜잭션**이다. 사용자가 5명이면 지갑 10개로 허용 목록을 전부 소진하고, 릴레이어·운영자 몫이 남지 않는다.

**해결 (D1 + D2) — 릴레이어 전용 + permit**

1. 트랜잭션을 제출하는 주소는 허용 목록 10개로 고정한다 (역할 배분은 §2.3).
2. 사용자·가맹점 지갑은 **토큰 보유 전용**이다. LCT 전송 훅은 `from`/`to`를 검사하므로 보유·수취에는 트랜잭션 제출 권한이 필요 없다.
3. `approve`가 필요한 자리는 전부 **EIP-2612 `permit`** 으로 대체한다. 백엔드가 지갑 키로 오프체인 서명을 만들고, 릴레이어가 `permit`을 제출한다. 지갑별 가스 지급 절차가 **완전히 소멸**한다.
4. 커스터디 모델에서는 이 방식이 기능 손실이 전혀 없고 프로비저닝이 더 짧다. 따라서 **허용 목록을 확장할 수 있게 된 뒤에도 릴레이어 전용 모델을 유지**한다. 확장은 여유분으로 쓴다.

**허용 목록 확장 (필요 시)**

데브넷 허용 목록은 확장 가능하다. 확장이 필요한 경우는 두 가지뿐이다.

| 상황                                             | 필요한 확장                                            |
| ------------------------------------------------ | ------------------------------------------------------ |
| ~~Q0 검증 결과가 touched-address gating인 경우~~ | **해당 없음 — sender-gating으로 확정됨(위 검증 결과)** |
| 릴레이어를 늘려 부하 테스트를 병렬화하는 경우    | index 28–29                                            |

**요청 문구는 이미 확정 가능하다**: "동일 니모닉 index 10–27 (§2.5 표의 18개 주소)을 허용 목록에 추가". 주소가 사전에 결정론적으로 정해져 있고 이미 가스도 있으므로, 확장은 시퀀서 설정 변경 한 번으로 끝난다.

**✅ Q0 검증 완료 (2026-07-30) — sender-gating 확정**

| 테스트                                                                | 결과                                           |
| --------------------------------------------------------------------- | ---------------------------------------------- |
| (a) 허용 목록 밖 주소(index 10)에서 직접 트랜잭션 제출                | **거부** — `-32100 transaction rejected`       |
| (b) 릴레이어(index 2)가 제출, `owner`가 허용 목록 밖인 `permit` 18건  | **전건 성공**                                  |
| (c) 릴레이어가 제출, `payer`·`recipient` 모두 허용 목록 밖인 `charge` | **성공** — tx `0xc0736ae4…b4055`, block 537929 |

(c)에서 mKRW 90,000이 허용 목록 밖 개인지갑(`0xBcd4042D…`)에서 실제로 출금되고, LCT 100,000이 허용 목록 밖 지자체지갑(`0x71bE63f3…`)으로 발행되었다. 결론:

> **시퀀서 정책은 트랜잭션 발신자(sender)만 게이팅한다.** 허용 목록 밖 주소는 토큰을 보유하고, 자신을 대상으로 한 이동을 받을 수 있다.

따라서 **D1/D2 릴레이어 전용 + permit 모델이 그대로 성립하며, 허용 목록 확장은 불필요**하다. 위 확장 시나리오는 부하 테스트용 여유분으로만 남긴다.

### 2.3 허용 목록 10개 주소 역할 배분

| idx | 주소                  | 역할                                                                  | 온체인 권한          |
| --- | --------------------- | --------------------------------------------------------------------- | -------------------- |
| 0   | `0xf39Fd6e5...92266`  | Deployer / Owner (지자체 = 조폐공사 겸)                               | `DEFAULT_ADMIN_ROLE` |
| 1   | `0x70997970...c79C8`  | **OPERATOR** — 명부 관리, mKRW mint, freeze, forceTransfer, 예산 fund | `OPERATOR_ROLE`      |
| 2   | `0x3C44CdDd...4293BC` | **RELAYER_A** — 충전 / 정산 / 출금                                    | `RELAYER_ROLE`       |
| 3   | `0x90F79bf6...93b906` | **RELAYER_B** — 취소 (nonce 경합 분리)                                | `RELAYER_ROLE`       |
| 4   | `0x15d34AAf...C6A65`  | **PB_RELAYER** — Privacy Boost 릴레이 제출자                          | —                    |
| 5   | `0x9965507D...B0A4dc` | **AUDITOR** — 감사자 EOA (감사 뷰 서명)                               | AuditGateway 등록    |
| 6   | `0x976EA740...3a0aa9` | PB 컨트랙트 배포자                                                    | —                    |
| 7   | `0x14dC7996...3d9955` | 예비 릴레이어 (부하 테스트 병렬 nonce)                                | `RELAYER_ROLE`       |
| 8   | `0x23618e81...B21E8f` | 예비                                                                  | —                    |
| 9   | `0xa0Ee7A14...a79720` | CI / E2E 전용                                                         | `RELAYER_ROLE`       |

사용자·가맹점 지갑은 **같은 니모닉의 index 10–27**에서 파생한다 (§2.5). D1 모델에서 이들은 트랜잭션을 제출하지 않으므로 허용 목록에 없어도 동작하며, 확장이 필요해질 경우 요청할 주소가 사전에 확정되어 있다.

### 2.4 환경 변수

> ⚠️ **여기 표는 일부가 빠져 있다.** 기준은 [`../.env.example`](../.env.example)이다.

```bash
# chain
RPC_URL=https://toss-0.optimism.io/rpc
CHAIN_ID=420120181
DEPLOYER_PK=0xac09...            # idx0
OPERATOR_PK=0x59c6...            # idx1
RELAYER_A_PK=0x5de4...           # idx2
RELAYER_B_PK=0x7c85...           # idx3
PB_RELAYER_PK=0x47e1...          # idx4
AUDITOR_PK=0x8b3a...             # idx5

# contracts (배포 후 주입)
ADDR_KRW= ADDR_KYC= ADDR_MERCHANT= ADDR_LCT= ADDR_SUBSIDY= ADDR_EXCHANGE=

# wallets — 데브넷과 동일 니모닉, index 10-27 (§2.5)
WALLET_MNEMONIC="test test test test test test test test test test test junk"
WALLET_INDEX_USER_BASE=10        # 사용자 k: 개인 10+2k / 정산 11+2k
WALLET_INDEX_MERCHANT_BASE=20    # 가맹점 j: 개인 20+2j / 정산 21+2j
KEYSTORE_MASTER_KEY=             # AES-256-GCM 32byte hex. 운영 전환 시 KMS

# demo (D11)
DEMO_USER_COUNT=5
DEMO_MERCHANT_COUNT=4
DEMO_USER_INITIAL_MKRW=1000000
DEMO_SUBSIDY_BUDGET=10000000

# app
DATABASE_URL=postgres://...
QR_HMAC_SECRET=
CANCEL_APPROVAL_TIMEOUT_SEC=300  # §16 Q1 협의 필요
CANCEL_SOFT_HOLD=true            # D6
PRIVACY_ADAPTER=mock|pb          # D8
DISCOUNT_RATE_BPS=1000           # 10%

# PRIVACY_ADAPTER=pb일 때 필수
PB_SERVER_URL=https://...
PB_APP_ID=app_...
PB_ADMIN_KEY=                    # 감사 API; 서버 secret으로만 보관
PRIVACY_POOL_ADDR=0x...          # PB server가 보고하는 실제 pool

# PB 감사/인증 선택 설정
PB_AUDIT_GATEWAY=0x...           # 지정 시 AUDITOR_ADDR 등록을 부팅 때 검증
PB_CLIENT_ID=
PB_CLIENT_SECRET=                # 둘은 반드시 함께 설정
PB_ALLOW_PLAINTEXT=false         # 로컬 plaintext PB에서만 true
PB_TIMEOUT_MS=180000

# 비용 리포트 가정값 (D9)
REPORT_GAS_PRICE_GWEI=0.001
REPORT_ETH_KRW=4500000
REPORT_OPENBANKING_FEE_KRW=40
REPORT_FIRMBANKING_FEE_KRW=350
```

실제 PB 로컬 프로파일은 수동으로 주소를 조합하지 않고 아래 순서로 기동한다.
`pb:local:setup`은 sibling PB의 Anvil·서버·인덱서·프루프 워커를 확인한 뒤 같은
체인에 Chak 컨트랙트를 배포하고, LCT TokenRegistry 등록·AuditGateway 감사자 등록,
온체인 명부/permit 시드, 격리된 `chak_pb` Postgres 마이그레이션과 PB 계정 등록까지
수행한다. `pb:local:status`는 어느 하나라도 일치하지 않거나 API가 Mock이면 실패한다.

```bash
pnpm pb:local:setup       # 최초/재검증; 정상 PB 스택과 컨트랙트는 재사용
pnpm pb:local:dev         # PB API(:3001) + Vite(:5180), Mock이면 기동 거부
pnpm pb:local:status      # PB readiness·배선·등록·API adapter 검증
pnpm pb:local:fresh       # PB 로컬 체인/개발 DB까지 명시적으로 새로 생성
```

### 2.5 데모 규모 — 사용자 5인 로테이션 (D11)

시연은 **사용자 5인 로테이션 + 가맹점 4곳**으로 고정한다. 지갑 18개는 데브넷 니모닉(`test ... junk`) index 10–27에서 파생한다. 별도 니모닉을 쓰지 않는 이유는 §2.2의 확장 시나리오에서 요청할 주소를 사전에 확정해 두기 위함이다. 전 주소 **가스 프리펀딩 완료 상태(10000 ETH)** 로 실측 확인했다.

| 페르소나            | 개인 지갑 (mKRW)           | 정산/지자체 지갑 (LCT)    |
| ------------------- | -------------------------- | ------------------------- |
| 사용자 1 김민수     | idx10 `0xBcd4042D…54096`   | idx11 `0x71bE63f3…c5788`  |
| 사용자 2 이서연     | idx12 `0xFABB0ac9…51694a`  | idx13 `0x1CBd3b27…73C9Ec` |
| 사용자 3 박지훈     | idx14 `0xdF3e18d6…C7097`   | idx15 `0xcd3B766C…64ce71` |
| 사용자 4 최유진     | idx16 `0x2546BcD3…ECEc30`  | idx17 `0xbDA5747b…1B197E` |
| 사용자 5 정하나     | idx18 `0xdD2FD458…Bf44C0`  | idx19 `0x8626f694…9C1199` |
| 가맹점 1 동네슈퍼   | idx20 `0x09DB0a93…2Dd55f`  | idx21 `0x02484cb5…f6627D` |
| 가맹점 2 우리정육점 | idx22 `0x08135Da0…5CC1BbE` | idx23 `0x5E661B79…2743F1` |
| 가맹점 3 헤어살롱   | idx24 `0x61097BA7…5fc295`  | idx25 `0xDf37F81d…C70913` |
| 가맹점 4 튼튼약국   | idx26 `0x553BC17A…3a7931`  | idx27 `0x87BdCE72…C78b5e` |

> 파생 규칙: `m/44'/60'/0'/0/{index}`. 개인 지갑 = `10 + 2k`, 정산 지갑 = `11 + 2k` (사용자 `k=0..4`), 가맹점은 `20 + 2j`, `21 + 2j` (`j=0..3`).
> 공개된 테스트 니모닉을 쓰므로 **가치 없는 데브넷 전용**이다. 키는 그래도 §6.2의 AES-256-GCM 키스토어를 거쳐 저장한다 — 운영 전환 시 신규 니모닉 + KMS로 교체되는 경로를 PoC에서 그대로 검증하기 위함이다.

**로테이션과 리셋**

시연을 반복 실행하려면 상태를 초기화할 수 있어야 한다.

```bash
pnpm demo:reset      # DB 트렁케이트 + 온체인 상태 재정렬 + 재시딩
pnpm demo:seed       # 시딩만
```

`demo:reset`이 하는 일:

1. 앱 테이블 트렁케이트 (`actors`·`wallets` 제외 — 페르소나·지갑 주소는 고정 유지)
2. **잔여 LCT 전량 소각**
   - 모든 지자체·정산 지갑의 풀 잔액을 `unshield`로 인출
   - 사용자 지자체 지갑의 LCT는 `redeem`이 불가하다(`NotActiveMerchant`). `forceTransfer(userGov → 회수용 가맹점 지갑)`으로 옮긴 뒤 `redeem`한다 — `forceTransfer`는 훅을 우회하는 OPERATOR 함수라 이 용도에 그대로 맞는다 (§4.5)
   - `redeem`으로 LCT를 소각하고 나온 mKRW를 운영자 지갑으로 회수
   - → `LCT.totalSupply() == 0`, `mKRW.balanceOf(Exchange) == 0`, **I1이 `0 == 0`으로 복원**
3. 사용자 개인지갑 mKRW를 `DEMO_USER_INITIAL_MKRW`로 재설정 (부족분 `mint` / 초과분 회수)
4. 할인 예산 `DEMO_SUBSIDY_BUDGET` 재편성
5. KYC 만료 갱신 (`now + 1년`), 가맹점 상태 `Active` 복원, 전 계정 `unfreeze`
6. `relayer_nonces` 재동기화 (§6.3)

온체인은 되감을 수 없으므로 **잔액을 초기값으로 맞추는 방식**이다. 누적 `usedRef`·이벤트 로그는 남지만 `ref`가 신규 UUID에서 파생되므로 충돌하지 않는다(§4.7). 리셋 직후 `/admin/metrics`의 I1 게이지가 `0 / 0 / delta 0`인지 확인하는 것을 리셋 성공 판정으로 삼는다.

로그인 화면은 5인 중 선택하는 페르소나 스위처이며, 시연자는 사용자↔가맹점을 화면 전환으로 오간다.

**규모 상한**: 사용자 5인·가맹점 4곳을 넘어서는 부하 테스트는 지갑을 추가 파생(idx 28+)하면 되고, D1 모델에서는 허용 목록 확장 없이도 가능하다 — 보유 전용이므로. 부하 테스트의 병목은 지갑 수가 아니라 **릴레이어 nonce 직렬화**이며(§6.3), 이때만 idx 28–29의 허용 목록 추가가 의미 있다.

또한 `demo:reset`의 회수 절차가 **`forceTransfer` 경로를 매 시연마다 실행**하게 되므로, 부정사용 강제 회수(§5 마지막 항목·§15.3)의 코드 경로가 자연스럽게 상시 검증된다.

---

## 3. 도메인 모델과 불변식

### 3.1 자산

| 자산 | 컨트랙트             | decimals | 의미                            |
| ---- | -------------------- | -------- | ------------------------------- |
| mKRW | `KRWMock`            | **0**    | 원화 스테이블코인 목업. 1 = 1원 |
| LCT  | `LocalCurrencyToken` | **0**    | 지역화폐 토큰. 1 = 1원          |

`decimals = 0`이므로 모든 금액은 `uint256` 정수 원 단위다. 스케일링·부동소수 오차가 구조적으로 발생하지 않는다. 프론트/백엔드도 전부 정수(원)로 다루며, `packages/shared/amount.ts`에서 표시 포맷만 담당한다.

### 3.2 지갑 4종

| 지갑                               | 보유                          | 트랜잭션 제출 | 온체인 등록                                |
| ---------------------------------- | ----------------------------- | ------------- | ------------------------------------------ |
| 사용자 개인 지갑                   | mKRW                          | **없음** (D1) | 없음. `linkedPayer`로 Exchange에 연결 (D7) |
| 사용자 지자체 지갑                 | LCT (풀 내부)                 | **없음**      | `KYCRegistry`                              |
| 가맹점 지자체 지갑 (**정산 지갑**) | LCT (풀 내부) + 정산받은 mKRW | **없음**      | `MerchantRegistry`                         |
| 가맹점 개인 지갑                   | 출금해 간 mKRW                | **없음**      | 없음                                       |

키는 전부 지자체(백엔드)가 보관한다. "개인 지갑"은 **권한 경계**를 표현하는 개념이며 — 백엔드는 개인 지갑 자금을 본인 요청 없이 움직이지 않는다 — PoC에서 키 보관 주체는 동일하다. 이 점은 시연 시 명확히 설명해야 한다.

### 3.3 불변식 (테스트·모니터링 대상)

| ID     | 불변식                                                          | 검증 위치                                        |
| ------ | --------------------------------------------------------------- | ------------------------------------------------ |
| **I1** | `mKRW.balanceOf(Exchange) == LCT.totalSupply()`                 | Foundry invariant test + `/admin/metrics` 게이지 |
| **I2** | 모든 개인 지갑에 대해 `LCT.balanceOf(개인지갑) == 0`            | 전송 훅이 구조적으로 보장 + 네거티브 테스트      |
| **I3** | `LCT.balanceOf(PrivacyPool) == Σ(풀 내부 은닉 잔액)`            | PB 인덱서 대조 잡 (5분 주기)                     |
| **I4** | `Σ subsidy.pullSubsidy == Σ charge.grossAmount × bps / 10000`   | 이벤트 대조                                      |
| **I5** | 모든 결제에 대해 `cancelled_amount <= amount`                   | DB CHECK 제약 + 온체인 `usedRef`                 |
| **I6** | `Σ redeem - Σ cancelAfterRedeem == Σ 가맹점 정산지갑 mKRW 유입` | 이벤트 대조                                      |

**I1이 가장 중요하다.** "원장 단일화로 대사 업무가 소멸하는가" 가설의 온체인 증거물이다. 현행은 조폐공사 원장과 은행 통장 2개를 맞춰야 하지만, 토큰화 시스템에서는 이 등호가 항상 성립하며 **불일치가 발생할 수 있는 상태 자체가 존재하지 않는다**. 운영자 콘솔에 실시간 게이지로 상시 노출한다.

---

## 4. 스마트 컨트랙트 명세

컨트랙트 6종. 배포 순서: `KRWMock` → `KYCRegistry` → `MerchantRegistry` → `LocalCurrencyToken` → `SubsidyTreasury` → `ChakExchange` → 상호 참조 배선(`setExchange`, `setPrivacyPool`, 롤 부여).

### 4.1 권한 매트릭스

| 함수                                          | Owner | OPERATOR | RELAYER | Exchange | 그 외 |
| --------------------------------------------- | :---: | :------: | :-----: | :------: | :---: |
| `KRWMock.mint`                                |       |    ✅    |         |          |       |
| `KYCRegistry.setKYC` / `revoke`               |       |    ✅    |         |          |       |
| `MerchantRegistry.register` / `setStatus`     |       |    ✅    |         |          |       |
| `LCT.mint` / `burn`                           |       |          |         |    ✅    |       |
| `LCT.freeze` / `unfreeze` / `pause`           |       |    ✅    |         |          |       |
| `LCT.forceTransfer`                           |       |    ✅    |         |          |       |
| `LCT.setPrivacyPool` / `setExchange`          |  ✅   |          |         |          |       |
| `SubsidyTreasury.fund`                        |       |    ✅    |         |          |       |
| `SubsidyTreasury.pullSubsidy`                 |       |          |         |    ✅    |       |
| `Exchange.charge` / `redeem` / `cancel*`      |       |          |   ✅    |          |       |
| `Exchange.setDiscountRate` / `setLinkedPayer` |       |    ✅    |         |          |       |

### 4.2 `KRWMock`

```solidity
contract KRWMock is ERC20, ERC20Permit, AccessControl {
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    constructor(address admin)
        ERC20("Mock KRW Stablecoin", "mKRW")
        ERC20Permit("Mock KRW Stablecoin")
    { _grantRole(DEFAULT_ADMIN_ROLE, admin); }

    function decimals() public pure override returns (uint8) { return 0; }

    /// @notice 은행 입금(온램프)을 대신하는 목업
    function mint(address to, uint256 amount) external onlyRole(OPERATOR_ROLE);
}
```

`ERC20Permit` 필수 (D2). 정책 훅은 없다 — mKRW는 담보 자산이며 접근 제어 대상이 아니다.

### 4.3 `KYCRegistry`

```solidity
contract KYCRegistry is AccessControl {
    mapping(address => uint64) public expiryOf;   // 0 = 미등록

    event KYCSet(address indexed account, uint64 expiry);
    event KYCRevoked(address indexed account);

    function setKYC(address a, uint64 expiry) external onlyRole(OPERATOR_ROLE);
    function revoke(address a) external onlyRole(OPERATOR_ROLE);   // expiryOf[a] = 0

    function isValid(address a) external view returns (bool) {
        uint64 e = expiryOf[a];
        return e != 0 && block.timestamp < e;
    }
}
```

만료는 **상태 저장 없이 시간 비교로 자동 실효**된다 — 별도 만료 배치가 필요 없다. `revoke`는 즉시 실효(계정 정지)용이다.

### 4.4 `MerchantRegistry`

```solidity
contract MerchantRegistry is AccessControl {
    enum Status { None, Active, Suspended, Terminated }

    struct Merchant {
        uint16 regionCode;      // 행정구역 코드 (지역 제한)
        uint16 businessCode;    // 업종 코드 (업종 제한)
        Status status;
        uint64 registeredAt;
    }
    mapping(address => Merchant) public merchants;

    event MerchantRegistered(address indexed a, uint16 regionCode, uint16 businessCode);
    event MerchantStatusChanged(address indexed a, Status status);

    function register(address a, uint16 regionCode, uint16 businessCode) external onlyRole(OPERATOR_ROLE);
    function setStatus(address a, Status s) external onlyRole(OPERATOR_ROLE);
    function isActive(address a) external view returns (bool);
    function regionOf(address a) external view returns (uint16);
}
```

**PoC에서 `regionCode`/`businessCode`는 기록·조회만 하고 전송 훅에서 강제하지 않는다.** 단일 지역 PoC라 지역 간 전송 케이스가 발생하지 않기 때문이다. "특정 지역·특정 가맹점만 사용" 요건은 `isActive` 게이트로 이미 충족되고, 코드 필드는 다지역 확장 시 훅에 조건을 추가할 자리를 예약해 둔 것이다. 이 점을 시연에서 설명한다.

### 4.5 `LocalCurrencyToken` (LCT) — 접근 제어의 핵심

```solidity
contract LocalCurrencyToken is ERC20, ERC20Permit, AccessControl {
    bytes32 public constant EXCHANGE_ROLE = keccak256("EXCHANGE_ROLE");
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    IKYCRegistry      public immutable kyc;
    IMerchantRegistry public immutable merchantRegistry;
    address public exchange;
    address public privacyPool;

    mapping(address => bool) public frozen;
    bool    public paused;
    bool    private _forcing;      // forceTransfer 중 훅 우회 플래그

    error TransferNotAllowed(address account);
    error AccountFrozen(address account);
    error TokenPaused();

    event Frozen(address indexed a);
    event Unfrozen(address indexed a);
    event ForcedTransfer(address indexed from, address indexed to, uint256 amount, string reason);

    function decimals() public pure override returns (uint8) { return 0; }

    // ---- 정책 훅 ----
    function _update(address from, address to, uint256 value) internal override {
        if (_forcing) { super._update(from, to, value); return; }
        if (paused) revert TokenPaused();
        if (from != address(0)) _checkParty(from);   // mint 시 from == 0
        if (to   != address(0)) _checkParty(to);     // burn 시 to   == 0
        super._update(from, to, value);
    }

    function _checkParty(address a) internal view {
        if (frozen[a]) revert AccountFrozen(a);
        if (a == exchange || a == privacyPool) return;   // 금고·풀은 허용
        if (kyc.isValid(a)) return;                      // KYC 유효 사용자
        if (merchantRegistry.isActive(a)) return;        // 활성 가맹점
        revert TransferNotAllowed(a);
    }

    // ---- Exchange 전용 ----
    function mint(address to, uint256 amount) external onlyRole(EXCHANGE_ROLE);
    function burn(address from, uint256 amount) external onlyRole(EXCHANGE_ROLE);  // allowance 불필요

    // ---- OPERATOR ----
    function freeze(address a)   external onlyRole(OPERATOR_ROLE);
    function unfreeze(address a) external onlyRole(OPERATOR_ROLE);
    function pause(bool p)       external onlyRole(OPERATOR_ROLE);

    /// @notice 부정 사용 강제 회수. 훅을 우회하므로 freeze된 계정에서도 회수 가능
    function forceTransfer(address from, address to, uint256 amount, string calldata reason)
        external onlyRole(OPERATOR_ROLE)
    {
        _forcing = true;
        _update(from, to, amount);
        _forcing = false;
        emit ForcedTransfer(from, to, amount, reason);
    }
}
```

**설계 노트**

- `burn(from, amount)`을 `EXCHANGE_ROLE` 전용으로 두어 **allowance 없이** 소각한다. `burnFrom` + 무한 approve 조합보다 단순하고, 정산·취소 경로에서 approve 관리가 사라진다.
- `mint`/`burn`도 `_update`를 통과하므로 훅 검사를 받는다. mint 대상은 KYC 유효 사용자, burn 대상은 활성 가맹점이어야 한다 — 정책이 발행·소각에도 적용된다.
- **풀 출금이 훅을 통과한다**는 점이 기획서 §5.2 주장의 실체다. `unshield`는 `privacyPool → 지자체지갑` 일반 전송이므로 `_checkParty(지자체지갑)`을 거친다. 따라서 **풀 안으로 숨어도 정책 밖으로 못 나간다.**
- `freeze`된 계정은 결제(풀 내부 전송의 최종 출금)·풀 출금·정산 모두 차단된다.
- `forceTransfer`는 훅을 완전 우회한다 — freeze 후 회수라는 순서상 필수이며, 회수 대상 주소가 명부에 없어도 동작해야 한다. 모든 호출이 `ForcedTransfer` 이벤트로 남는다.

### 4.6 `SubsidyTreasury`

```solidity
contract SubsidyTreasury is AccessControl {
    IERC20  public immutable krw;
    address public exchange;

    error OnlyExchange();
    error InsufficientBudget(uint256 requested, uint256 available);

    event Funded(uint256 amount, uint256 balance);
    event SubsidyPulled(uint256 amount, uint256 remaining);

    /// @notice 지자체 할인 보전 예산 편성. 호출자 지갑에서 pull (permit 선행)
    function fund(uint256 amount) external onlyRole(OPERATOR_ROLE);

    /// @notice Exchange만, charge 트랜잭션 안에서만 호출 가능
    function pullSubsidy(uint256 amount) external {
        if (msg.sender != exchange) revert OnlyExchange();
        uint256 bal = krw.balanceOf(address(this));
        if (bal < amount) revert InsufficientBudget(amount, bal);
        krw.transfer(exchange, amount);
        emit SubsidyPulled(amount, bal - amount);
    }

    function available() external view returns (uint256);
}
```

예산 소진 시 `charge`가 revert된다. **이것이 현행의 "판매 중단"과 동일한 동작**이며, 의도된 실패다. 백엔드는 이를 `INSUFFICIENT_SUBSIDY_BUDGET`로 매핑해 사용자에게 "금일 판매 마감" 문구를 노출한다.

### 4.7 `ChakExchange` — 유일한 진입점

```solidity
contract ChakExchange is AccessControl, ReentrancyGuard {
    bytes32 public constant RELAYER_ROLE  = keccak256("RELAYER_ROLE");
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    IERC20            public immutable krw;
    ILCT              public immutable lct;
    SubsidyTreasury   public immutable subsidy;
    IKYCRegistry      public immutable kyc;
    IMerchantRegistry public immutable merchantRegistry;

    uint16 public discountRateBps;                    // 1000 = 10%
    mapping(address govWallet => address personal) public linkedPayer;   // D7
    mapping(bytes32 => bool) public usedRef;          // D5 온체인 멱등성 (4개 진입점 공유)

    error NotKYCValid(address a);
    error NotActiveMerchant(address a);
    error PayerNotLinked(address gov, address payer);
    error RefAlreadyUsed(bytes32 ref);
    error InsufficientMerchantFunds(address merchant, uint256 need, uint256 have);
    error ZeroAmount();

    event Charged(address indexed payer, address indexed recipient,
                  uint256 gross, uint256 payerAmount, uint256 subsidyAmount, bytes32 ref);
    event Redeemed(address indexed merchant, uint256 amount, bytes32 ref);
    event CancelledBeforeRedeem(address indexed user, address indexed merchant, uint256 amount, bytes32 ref);
    event CancelledAfterRedeem(address indexed user, address indexed merchant, uint256 amount, bytes32 ref);
```

#### 1) 충전

```solidity
    /// @notice 개인지갑에서 (100-r)%, 할인예산에서 r%를 받아 100% LCT 발행
    function charge(address payer, address recipient, uint256 gross, bytes32 ref)
        external onlyRole(RELAYER_ROLE) nonReentrant
    {
        if (gross == 0) revert ZeroAmount();
        if (usedRef[ref]) revert RefAlreadyUsed(ref);
        usedRef[ref] = true;
        if (!kyc.isValid(recipient)) revert NotKYCValid(recipient);
        if (linkedPayer[recipient] != payer) revert PayerNotLinked(recipient, payer);

        uint256 subsidyAmount = (gross * discountRateBps) / 10_000;   // floor
        uint256 payerAmount   = gross - subsidyAmount;                // 나머지 전액

        krw.transferFrom(payer, address(this), payerAmount);   // permit으로 사전 승인
        subsidy.pullSubsidy(subsidyAmount);                    // treasury → this
        lct.mint(recipient, gross);                            // = payerAmount + subsidyAmount

        emit Charged(payer, recipient, gross, payerAmount, subsidyAmount, ref);
    }
```

**반올림 규칙**: 보조금은 내림, 사용자 부담액이 나머지를 흡수한다. `payerAmount + subsidyAmount == gross`가 항상 성립하므로 **I1에 누수가 생기지 않는다.** (예: gross=10,005, bps=1000 → subsidy=1,000, payer=9,005)

#### 2) 정산

```solidity
    /// @notice 등록 가맹점 전용. LCT를 소각하고 동액 mKRW 지급. 토큰 현금화의 유일한 경로(깡 차단)
    function redeem(address merchant, uint256 amount, bytes32 ref)
        external onlyRole(RELAYER_ROLE) nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        if (usedRef[ref]) revert RefAlreadyUsed(ref);
        usedRef[ref] = true;
        if (!merchantRegistry.isActive(merchant)) revert NotActiveMerchant(merchant);

        lct.burn(merchant, amount);          // EXCHANGE_ROLE, allowance 불필요
        krw.transfer(merchant, amount);      // 정산 지갑으로

        emit Redeemed(merchant, amount, ref);
    }
```

#### 3) 취소 — 정산 전 (S2: 이미 unshield된 LCT가 정산 지갑에 있는 경우)

```solidity
    /// @notice 가맹점 승인 후 LCT만 역이동. 실자금(mKRW) 이동 없음
    function cancelBeforeRedeem(address user, address merchant, uint256 amount, bytes32 paymentRef)
        external onlyRole(RELAYER_ROLE) nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        if (usedRef[paymentRef]) revert RefAlreadyUsed(paymentRef);
        usedRef[paymentRef] = true;
        if (!kyc.isValid(user)) revert NotKYCValid(user);

        lct.burn(merchant, amount);   // 가맹점 정산지갑에서 소각
        lct.mint(user, amount);       // 사용자 지자체지갑으로 재발행

        emit CancelledBeforeRedeem(user, merchant, amount, paymentRef);
    }
```

> **burn+mint를 쓰는 이유**: 순효과는 `transferFrom(merchant, user, amount)`과 동일하지만 **allowance가 필요 없고**, `totalSupply` 변동이 0이므로 **I1이 그대로 보존**된다. 훅은 두 다리 모두에서 작동한다(`burn`→가맹점 활성 검사, `mint`→사용자 KYC 검사).

#### 4) 취소 — 정산 후 (S3)

```solidity
    /// @notice 가맹점 mKRW 잔액에서 차감하고 동액 LCT를 사용자에게 재발행
    ///         잔액 부족 시 revert — 자동 상계나 운영자 대납 없음
    function cancelAfterRedeem(address user, address merchant, uint256 amount, bytes32 paymentRef)
        external onlyRole(RELAYER_ROLE) nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        if (usedRef[paymentRef]) revert RefAlreadyUsed(paymentRef);
        usedRef[paymentRef] = true;
        if (!kyc.isValid(user)) revert NotKYCValid(user);

        uint256 have = krw.balanceOf(merchant);
        if (have < amount) revert InsufficientMerchantFunds(merchant, amount, have);

        krw.transferFrom(merchant, address(this), amount);   // permit으로 사전 승인
        lct.mint(user, amount);

        emit CancelledAfterRedeem(user, merchant, amount, paymentRef);
    }
}
```

`InsufficientMerchantFunds`를 명시적 커스텀 에러로 두어, ERC-20 기본 revert와 구분해 사용자에게 정확한 실패 사유("가맹점 정산 잔액 부족 — 가맹점과 직접 협의")를 안내한다. **잔액 확인을 `transferFrom` 앞에 중복으로 둔 것은 의도적**이다.

**`usedRef` 네임스페이스**는 4개 진입점이 공유한다. 따라서 `ref`는 **전역 유일**해야 한다:

| 진입점                                     | `ref`                           |
| ------------------------------------------ | ------------------------------- |
| `charge`                                   | `keccak256(charges.id)`         |
| `redeem`                                   | `keccak256(redemptions.id)`     |
| `cancelBeforeRedeem` / `cancelAfterRedeem` | `keccak256(cancel_requests.id)` |

전부 UUIDv4 기반이라 충돌하지 않는다. 각 테이블의 `onchain_ref UNIQUE` 제약이 백엔드 측에서도 이를 이중으로 보장한다. `RefAlreadyUsed` revert는 **실패가 아니라 "이미 처리됨"** 이므로, 백엔드는 이를 성공으로 수렴시키고 온체인 이벤트를 조회해 상태를 확정한다 (§8.6 표 참조).

> `cancelBeforeRedeem`과 `cancelAfterRedeem`은 하나의 '취소' 요청이 자금 소재에 따라 호출하는 두 실행 경로일 뿐이다. 온체인에는 승인 서명 검증 로직을 두지 않고, **백엔드 상태머신이 가맹점 승인 이벤트를 확인한 뒤에만 트랜잭션을 생성**한다 (§5).

### 4.8 I1 보존 증명

| 연산                           | `mKRW.balanceOf(Exchange)`             | `LCT.totalSupply()`   |
| ------------------------------ | -------------------------------------- | --------------------- |
| `charge(gross)`                | `+payerAmount +subsidyAmount = +gross` | `+gross`              |
| `redeem(amount)`               | `-amount`                              | `-amount`             |
| 결제 (풀 내부 전송)            | `0`                                    | `0`                   |
| `cancelBeforeRedeem(amount)`   | `0`                                    | `-amount +amount = 0` |
| `cancelAfterRedeem(amount)`    | `+amount`                              | `+amount`             |
| `withdraw` (정산지갑→개인지갑) | `0`                                    | `0`                   |
| `forceTransfer`                | `0`                                    | `0`                   |

**모든 진입점이 양변을 동액 변동시킨다.** 배포 직후 `0 == 0`에서 시작하므로 등호는 영구히 성립한다. Foundry invariant 테스트로 랜덤 콜 시퀀스에 대해 검증한다.

### 4.9 프로비저닝 시 필요한 permit 승인 (4종)

기술계획서 §3에는 2종만 기재되어 있다. 구현 중 두 개가 더 필요함이 드러났다.

| #   | 소유자                    | spender                   | 토큰     | 용도                  |
| --- | ------------------------- | ------------------------- | -------- | --------------------- |
| 1   | 사용자 개인 지갑          | `ChakExchange`            | mKRW     | 충전                  |
| 2   | 사용자·가맹점 지자체 지갑 | 프라이버시 어댑터 spender | LCT      | shield / 은닉 전송    |
| 3   | **가맹점 정산 지갑**      | **`ChakExchange`**        | **mKRW** | **정산 후 취소 (S3)** |
| 4   | **가맹점 정산 지갑**      | **`RELAYER_A`**           | **mKRW** | **출금**              |

**#3과 #4의 spender가 다른 이유** — 승인은 `transferFrom`을 *호출하는 주체*에게 준다.

- S3 취소에서는 `ChakExchange.cancelAfterRedeem`이 내부에서 `krw.transferFrom(merchant, exchange, amt)`을 호출한다 → spender = Exchange.
- 출금은 릴레이어가 `krw.transferFrom(정산지갑, 개인지갑, amt)`을 직접 호출한다 → spender = 릴레이어.

Exchange 앞으로 준 승인은 Exchange가 호출할 때만 쓸 수 있으므로 하나로 겸용할 수 없다. #4가 없으면 출금이 `ERC20InsufficientAllowance`로 실패한다.

> #2의 spender는 **PB relayer EOA(idx4)** 다. Mock 모드에서는 이 EOA가 풀 역할도
> 하고, PB 모드에서는 사용자 지갑의 LCT를 인수한 뒤 PB SDK가 만든 pool deposit
> calldata를 제출한다. 실제 PB pool을 spender로 승인하면 sender allowlist 조건에서
> 사용자 approve/deposit 제출 문제가 다시 생기므로 relayer 승인을 유지한다.

전부 `type(uint256).max` 1회성, `permit` 서명 + 릴레이어 제출. 지갑별 가스 지급 절차는 없다 (D2).

---

## 5. 취소 처리 — 정밀 상태 모델

기술계획서 §5의 "정산 전/후" 2분기를 구현 가능한 수준으로 정밀화한다 (D3).

### 5.1 자금 소재 4상태

가맹점이 결제로 받은 가치는 시간에 따라 4곳을 이동한다. 취소 처리 방식은 **취소 실행 시점에 그 가치가 어디 있는지**로 결정된다.

```mermaid
flowchart LR
  S1["S1<br/>가맹점 풀 계정<br/>(LCT, 은닉)"] -->|unshield| S2["S2<br/>가맹점 정산지갑<br/>(LCT, 공개)"]
  S2 -->|redeem| S3["S3<br/>가맹점 정산지갑<br/>(mKRW)"]
  S3 -->|withdraw| S4["S4<br/>가맹점 개인지갑<br/>(mKRW)"]
```

| 상태   | 자금 소재                  | 취소 처리                                   | 온체인 호출 | 실자금 이동 |
| ------ | -------------------------- | ------------------------------------------- | ----------- | ----------- |
| **S1** | 가맹점 풀 계정 (LCT 은닉)  | **풀 내부 은닉 역전송** (가맹점→사용자)     | 없음 (PB만) | 없음        |
| **S2** | 가맹점 정산지갑 (LCT 공개) | `cancelBeforeRedeem` → 사용자 풀에 재shield | 2 tx        | 없음        |
| **S3** | 가맹점 정산지갑 (mKRW)     | `cancelAfterRedeem` → 사용자 풀에 재shield  | 2 tx        | mKRW 차감   |
| **S4** | 가맹점 개인지갑 (mKRW)     | **처리 불가** → `failed`, 직접 협의(민사)   | 없음        | —           |

**정상 흐름에서는 S1이 압도적으로 많다.** 가맹점이 정산(redeem)하기 전까지 자금은 풀에 있고, 이때 취소는 결제의 정확한 역전송이다.

**D4 — S1을 풀 내부 역전송으로 처리하는 이유**

기술계획서 §7은 "인출(unshield) — 정산 1단계, **취소 시 LCT 역이동**"으로 적어 취소마다 unshield가 발생하는 것처럼 읽힌다. 그러나 그렇게 하면:

- 취소의 **존재와 금액이 공개**된다. 결제는 숨겼는데 취소가 공개되면 "취소된 결제"의 금액과 시각이 노출되고, 가맹점 매출 추정의 단서가 된다 — 프라이버시 목적 훼손.
- 트랜잭션이 3개(unshield → cancelBeforeRedeem → shield) 필요해 가스와 지연이 3배다.

풀 내부 역전송은 **가스 최소, 프라이버시 유지, 원장 역기재와 의미상 동일**하다. `cancelBeforeRedeem`은 S2 전용으로 남긴다(가맹점이 unshield 후 redeem 전에 멈춘 상태 — 실제로 발생 가능하다).

### 5.2 전체 흐름

```mermaid
sequenceDiagram
  autonumber
  participant U as 사용자 앱
  participant API as 백엔드
  participant M as 가맹점 앱
  participant PB as Privacy Boost
  participant EX as ChakExchange

  U->>API: POST /refund-requests {paymentId, amount, idempotencyKey}
  API->>API: 결제 존재·금액·중복취소·S4여부 검증
  API->>API: cancel_requests 생성 (pending_approval), 소프트홀드 설정
  API-->>M: SSE: 승인 요청 카드
  alt 거절 또는 타임아웃
    M->>API: POST /merchant/refund-approvals/:id {approve:false}
    API->>API: status=rejected|expired, 홀드 해제
    API-->>U: SSE: 취소 실패 — 가맹점과 직접 협의 안내
  else 승인
    M->>API: POST /merchant/refund-approvals/:id {approve:true}
    API->>API: status=approved
    API->>API: 실행 시점 자금 소재 재판정 (D6)
    alt S1
      API->>PB: 은닉 역전송 merchant→user
    else S2
      API->>EX: cancelBeforeRedeem(user, merchant, amt, ref)
      API->>PB: shield(user, amt)
    else S3
      API->>EX: cancelAfterRedeem(user, merchant, amt, ref)
      API->>PB: shield(user, amt)
    end
    API->>API: status=completed, payments.cancelled_amount += amt
    API-->>U: SSE: 취소 완료
  end
```

### 5.3 자금 소재 판정 알고리즘

```ts
async function resolveBranch(
  merchant: Merchant,
  amount: bigint,
): Promise<'S1' | 'S2' | 'S3' | 'S4'> {
  const poolLct = await privacy.balanceOf(merchant.govWallet); // 은닉 잔액
  if (poolLct >= amount) return 'S1';

  const openLct = await lct.read.balanceOf([merchant.govWallet]);
  if (poolLct + openLct >= amount) return 'S2'; // 필요 시 부분 조합 → 단순화: S2 단독 처리

  const mkrw = await krw.read.balanceOf([merchant.govWallet]);
  if (mkrw >= amount) return 'S3';

  return 'S4'; // 처리 불가
}
```

**PoC 단순화**: 한 취소 요청을 여러 상태에 걸쳐 분할 처리하지 않는다. 단일 상태에서 전액 충당 가능한 첫 상태를 고른다. 전액을 충당할 수 있는 상태가 없으면 `S4`로 판정하고 실패시킨다 (`FUNDS_UNAVAILABLE`). 분할 충당은 구현 복잡도만 늘리고 시연 가치가 없다.

### 5.4 경합 처리 (D6)

**문제**: 사용자가 취소를 요청하고 가맹점 승인을 기다리는 동안, 같은 가맹점이 정산(redeem)이나 출금(withdraw)을 실행하면 자금 소재가 S1→S3→S4로 이동한다. 요청 시점 판정을 신뢰하면 S1 경로가 잔액 부족으로 revert한다. 최악의 경우 S4로 빠져 **정산 전이었던 취소가 처리 불가가 된다.**

**대응 3단**

1. **실행 시점 재판정** — 분기 판정은 가맹점 승인 직후, 트랜잭션 생성 바로 앞에서 수행한다. 요청 시점에 계산한 값은 UI 표시용일 뿐 실행에 쓰지 않는다.
2. **1회 자동 재분기** — 실행이 잔액 부족으로 revert하면 `resolveBranch`를 다시 돌려 한 단계 아래 상태로 1회 재시도한다. 두 번째도 실패하면 `failed`.
3. **소프트 홀드** (`CANCEL_SOFT_HOLD=true`, 권장) — `pending_approval`/`approved` 상태 취소 금액의 합만큼 해당 가맹점의 **정산·출금 가능액을 차감**한다.

   ```
   redeemable = poolLct  - Σ(pending_cancel_amount)
   withdrawable = mkrw   - Σ(pending_cancel_amount where branch >= S3)
   ```

   이는 **운영자 담보금 적립이 아니다** — 가맹점 자기 자금의 인출 순서만 조정하는 것이므로 회의록의 "재원은 가맹점 개인 재원" 원칙에 위배되지 않는다. 시연을 결정론적으로 만들고 S4 실패 케이스를 사실상 제거한다. 홀드 지속 시간은 승인 타임아웃(§16 Q1)으로 상한이 잡힌다.

   막혔을 때 돌려주는 코드는 **보류가 없었더라면 됐을 일인지**로 가른다 —
   보류를 빼기 전 상한(상환이면 상품권 잔액, 출금이면 정산 지갑 원화)이 요청액을
   덮는데도 막혔으면 `AMOUNT_HELD_BY_PENDING_CANCEL`, 아니면 `INSUFFICIENT_BALANCE`다.
   둘이 한 코드를 쓰던 동안에는 열려 있는 취소가 하나도 없는 가맹점도 '취소 승인
   대기 중인 금액이 있어…'를 받고 오지 않을 승인을 기다렸다.

4. **읽기-쓰기 일관성** — `/merchant/payouts`는 상환 receipt를 받은 그 자리에서
   `merchantSummary`를 다시 읽는다. 상환으로 찍힌 mKRW가 아직 보이지 않는 노드 뷰에
   닿으면 바로 뒤 출금 관문이 자기가 방금 만든 돈을 못 찾고 되돌아섰고, 상환은 이미
   체인에 나간 뒤라 원화가 정산 지갑에 갇혔다(가맹점이 다시 누르면 회수되지만
   그때는 이유가 '취소 대기'로 잘못 적혀 있었다). 그래서 `merchantSummary`의 체인
   조회도 `preflight`와 같은 head 워터마크(§chain/head.ts)를 앞세운다.

### 5.5 부분 취소

`payments.cancelled_amount`(기본 0)로 누적 관리하고 `CHECK (cancelled_amount <= amount)`를 건다. 신규 취소 요청 시 `amount <= payments.amount - cancelled_amount - Σ(진행 중 취소)` 를 검증한다.

온체인에서는 `paymentRef`가 취소 1건당 유일해야 하므로 `ref = keccak256(cancelRequestId)`를 쓴다. 결제 단위가 아니라 **취소 요청 단위**로 멱등성을 잡는 것이다. 컨트랙트는 결제 총액을 모르므로(풀 내부 은닉) 초과 취소를 막을 수 없고, 금액 수준 권한은 불가피하게 백엔드에 있다 — 이 한계를 문서에 명시한다. 온체인이 보장하는 것은 **동일 취소 요청의 재실행 차단**이다.

부분 취소를 PoC 시연 범위에 넣을지는 §16 Q2.

---

## 6. 지갑 프로비저닝과 키 관리

### 6.1 프로비저닝 절차 (가입 시 1회)

D1/D2 반영. **가스 지급 단계가 없다.**

```
1. HD 파생: 사용자 k → m/44'/60'/0'/0/{10+2k} 개인, {11+2k} 지자체
             가맹점 j → m/44'/60'/0'/0/{20+2j} 개인, {21+2j} 정산      (§2.5)
2. 개인키 암호화 저장 (AES-256-GCM, 마스터키 env → 운영 전환 시 KMS)
3. 명부 등록 (OPERATOR 제출)
   - 사용자: KYCRegistry.setKYC(지자체지갑, now + 1년)
   - 가맹점: MerchantRegistry.register(지자체지갑, regionCode, businessCode)
4. linkedPayer 등록 (OPERATOR): Exchange.setLinkedPayer(지자체지갑, 개인지갑)   [사용자만]
5. permit 승인 3종 (§4.9) — 백엔드가 서명, 릴레이어가 제출
6. PB 계정 등록: AuthRegistry에 풀 계정 생성 (PB_RELAYER 제출)
   풀 키는 지자체지갑 EOA 키에서 파생 → 별도 관리 불필요
7. 초기 mKRW mint (온램프 목업): KRWMock.mint(개인지갑, 초기잔액)   [사용자만]
```

프로비저닝 전체를 `provisioning_jobs` 테이블의 단계별 상태머신으로 관리한다. 중간에 죽어도 복구 스윕이 재개한다(§8.5).

### 6.2 키스토어

```ts
// apps/api/src/wallets/keystore.ts
interface EncryptedKey { iv: string; tag: string; ciphertext: string; version: 1 }

encrypt(pk: Hex): EncryptedKey    // AES-256-GCM, key = KEYSTORE_MASTER_KEY
decrypt(e: EncryptedKey): Hex     // 메모리 상주 최소화, 사용 직후 폐기
signer(walletId): Promise<PrivateKeyAccount>   // viem account, LRU 캐시 (TTL 60s)
```

로그에 개인키·복호화 결과가 절대 나가지 않도록 pino redact 설정(`*.privateKey`, `*.ciphertext`, `*.mnemonic`)을 강제한다.

### 6.3 릴레이어와 nonce 관리

허용 목록 EOA 4개(A/B/예비/CI)가 모든 트랜잭션을 제출한다. nonce 경합이 유일한 실질 리스크다.

```sql
CREATE TABLE relayer_nonces (
  relayer     text PRIMARY KEY,
  next_nonce  bigint NOT NULL
);
```

- nonce 할당은 `SELECT ... FOR UPDATE` 로 직렬화한다. 릴레이어별 워커 1개만 트랜잭션을 서명·제출한다.
- 부팅 시 `eth_getTransactionCount(relayer, 'pending')`으로 `next_nonce`를 재동기화한다.
- 트랜잭션은 전부 `chain_txs`에 먼저 기록하고(nonce 확정 포함) 그 다음 제출한다 — **크래시해도 어떤 nonce로 무엇을 보냈는지 복원 가능**하다.
- 15초 내 미채굴 시 **동일 nonce + 가스 상향(1.25배)** 으로 재제출한다. 절대 nonce를 건너뛰지 않는다.
- 워크로드 분리: `RELAYER_A` = 충전/정산/출금, `RELAYER_B` = 취소. 취소가 충전 큐 뒤에 밀리지 않게 한다.

---

## 7. Privacy Boost 통합

### 7.1 접점 5곳

| 접점               | 언제                                   | 공개 여부                        |
| ------------------ | -------------------------------------- | -------------------------------- |
| `shield` (예치)    | 충전 2단계, 취소 완료 후 사용자 재예치 | 입금 사실·금액 공개              |
| `send` (은닉 전송) | 결제, **정산 전 취소(S1)**             | 완전 은닉 (상대방·금액·잔액)     |
| `unshield` (인출)  | 정산 1단계, S2 취소 준비               | 출금 사실·금액 공개, LCT 훅 통과 |
| `balanceOf`        | 잔액 조회                              | 소유자·감사자만                  |
| `audit`            | 운영자 콘솔 감사 뷰                    | 등록된 감사자에게만              |

### 7.2 `PrivacyPort` 인터페이스 (D8)

```ts
// packages/privacy/src/port.ts
export type PbRef = string; // PB 트랜잭션 참조
export type Address = `0x${string}`;

export interface PrivacyPort {
  registerAccount(govWallet: Address): Promise<void>;

  shield(owner: Address, amount: bigint, operationId: string): Promise<PbRef>;
  send(
    from: Address,
    to: Address,
    amount: bigint,
    memo?: Record<string, string>,
    operationId?: string,
  ): Promise<PbRef>;
  unshield(owner: Address, amount: bigint, operationId: string): Promise<PbRef>;

  balanceOf(owner: Address): Promise<bigint>;
  history(owner: Address, limit?: number): Promise<PbEntry[]>;

  /** preconfirmed → completed 두 단계를 콜백으로 전달 */
  watch(
    ref: PbRef,
    cb: (s: 'preconfirmed' | 'completed' | 'failed', d?: unknown) => void,
  ): Unsubscribe;

  /** 감사 뷰: 감사자 서명 세션으로 복호화 조회 */
  auditDecrypt(auditor: Address, target: Address | null, range?: TimeRange): Promise<PbEntry[]>;
}
```

### 7.3 구현 프로파일과 완료 경계

| 프로파일 | 어댑터            | 동작                                                                | 상태                      |
| -------- | ----------------- | ------------------------------------------------------------------- | ------------------------- |
| Mock PoC | `MockPrivacyPort` | `shield`/`unshield` 실제 LCT 이동, `send`는 Postgres 내부 은닉 기장 | **완료·기본값**           |
| PB       | `PbPrivacyPort`   | 실제 SDK/인덱서/relay/pool/AuditGateway                             | **완료·명시적 설정 필요** |

PB 계정은 커스터디 지갑 서명에서 파생하며, SDK가 생성한 복구 니모닉은 앱
키스토어 master key로 AES-256-GCM 암호화해 `pb_accounts`에 저장한다. 계정/operation
저장은 provisioning·submit보다 먼저 수행한다. `send`와 `unshield`의 응답이 유실되어
결과를 알 수 없으면 같은 요청을 재제출하지 않고 PB history와 대조한다.

Shield는 SDK `prepareShield` 결과를 먼저 영속화한 뒤 PB relayer가
`transferFrom(owner, relayer)`와 PB pool deposit calldata를 제출하고 SDK
`finalizeShield`로 request ID를 확정한다. 따라서 사용자 EOA는 체인 트랜잭션을
제출하지 않고 toss-0 sender allowlist와 D1을 보존한다.

`PRIVACY_ADAPTER=pb` 부팅은 PB server chain/pool, LCT `privacyPool`, LCT
`privacyRelayer`를 교차 검증한다. `PB_AUDIT_GATEWAY`가 설정되면 `AUDITOR_ADDR`의
on-chain 등록도 검증한다. 불일치하면 Mock으로 fallback하지 않고 실패하며 `/health`
는 검증된 adapter/chain/pool/relay를 보고한다.

Mock의 내부 send는 ERC-20 `_update`를 호출하지 않으므로 API의 `PolicyPrivacyPort`가
매 전송 직전에 pause, 양쪽 freeze, 사용자 KYC, 가맹점 active를 체인에서 읽어 같은
정책을 강제한다. 잔액 변경과 감사 entry는 한 DB 트랜잭션이고 operation ID가
unique ref가 되어 crash/retry에도 한 번만 반영된다.

PB SDK rc.6은 custom token provider의 Phase-A wallet bootstrap에 API-secret 자격증명을
전달하는 표면이 없다. API secret을 설정한 경우 bootstrap은 활성화된 `app_id_only`를
사용하고, 이어지는 full-session `/api/v1/auth/token` 교환은 API secret과 ViewAuth를
PB WASM 암호화 transport로 전달한다. 운영에서 app-id bootstrap까지 credential로
보호하려면 PB SDK가 `clientId`/`appAuthPayload` bootstrap 입력을 노출한 버전으로
올려야 한다. secret은 브라우저나 로그로 전달하지 않는다.

### 7.4 지연 특성

| 단계           | 목표  | 근거                                                                                           |
| -------------- | ----- | ---------------------------------------------------------------------------------------------- |
| `preconfirmed` | < 1초 | 사용자 화면 "결제 완료" + 가맹점 실시간 알림. **손님이 보는 앞에서 1초 안에 울리는 것이 목표** |
| `completed`    | 3~4초 | 영수증 확정 = 정산 확정. 1초 블록 × 3~4블록                                                    |

데브넷 블록 타임이 1초이므로 단순 블록 포함만으로는 1초 미만을 보장할 수 없다. **`preconfirmed`의 정의를 명확히 해야 한다** — PB 릴레이의 수락 응답(mempool/시퀀서 수락) 시점으로 정의하고, 실측 p50/p95/p99를 `/admin/metrics`에 상시 노출한다. 목표 미달 시 사용자 UX를 "승인 요청 중 → 승인 완료" 2단으로 조정하는 것을 대안으로 준비한다.

### 7.5 감사 뷰

- Mock profile은 감사자 EOA(idx5)가 `LocalCurrencyToken.logAuditRead`로 결과 digest를
  온체인 기록한 뒤 DB 기장을 반환하고, `audit_reads`에 tx hash를 미러링한다.
- PB profile은 PB `AuditGateway` + 등록 감사자 EIP-712 서명으로 실제 감사 레코드를 조회한다.
- PB 감사 응답은 **거래 단위가 아니라 note 단위**이고, 계정별 시야다. 한 번의
  11,000원 전송이 샌드박스에서 이렇게 돌아왔다.

  | 어느 장부 | from → to         | 금액                      |
  | --------- | ----------------- | ------------------------- |
  | 보낸 쪽   | 김민수 → 동네슈퍼 | 10,000 (쓴 노트)          |
  | 보낸 쪽   | 김민수 → 동네슈퍼 | 9,000 (쓴 노트)           |
  | 보낸 쪽   | 김민수 → 김민수   | 8,000 (거스름)            |
  | 받는 쪽   | 김민수 → 동네슈퍼 | 11,000 (= 19,000 − 8,000) |

  인출도 같다 — 40,000원 인출이 5,000·10,000·20,000… 노트로 흩어져 적힌다.
  예치는 노트를 새로 만드는 일이라 쪼개지지 않는다.

- 그래서 `PbEntry.viewer`(어느 계정 장부에서 읽었는지)를 함께 싣고, `domain/auditFold`가
  (사건을 낸 계정, `createdAt` 초)로 묶어 한 줄로 세운다. 받는 쪽 장부에서 읽은 줄이
  실제로 오간 금액이고, 없으면 쓴 노트에서 거스름을 빼서 셈한다. 쓴 노트와 거스름은
  그 줄의 `parts[]`로 내려간다. 기장을 다시 짜는 것이 아니라 같은 사건을 한 줄로
  세우는 것이며, **모양이 애매하면 접지 않는다** — 잘못 접혀 사라진 결제는 감사자가
  의심할 길조차 없으므로 줄이 하나 더 서는 쪽이 낫다.
- `auditDecrypt`의 중복 제거는 `ref`(계정·`createdAt`·nullifier)로만 한다. 예전처럼
  종류·금액·시각·당사자로 묶으면 금액이 같은 **다른 노트**가 지워져 합이 맞지 않았다.
- 응답의 `tx`는 PB가 준 값이 아니라 `pb_operations` 저널에서 (kind, amount, 당사자,
  ±10분)으로 되찾은 것이다. 접기 전에는 쓴 노트 하나하나가 저널의 해시를 먼저 집어
  가 정작 그 사건의 줄이 비어 보였다 (샌드박스 110줄 중 65줄만 링크가 붙었고, 인출은
  11줄 중 3줄뿐이었다). 접은 뒤에는 69줄 중 68줄에 붙는다. 저널에 없는 사건(예:
  `demo:reset` 이전)은 여전히 `tx`가 빈다.
- 따라서 Mock 결과를 실제 viewing-key 복호화라고 표현하지 않는다.
- 풀 내부에는 수신자 제한 규칙을 걸 수 없다. 커스터디 구조가 이를 보완한다 — 모든 은닉 전송은 백엔드만 생성하고, 취소 관련 전송은 가맹점 승인 이벤트가 선행된 경우에만 생성한다.

---

## 8. 백엔드 구조

### 8.1 모듈 구성

```
apps/api/src/
├─ server.ts config.ts
├─ db/            schema.ts  migrations/  tx.ts(트랜잭션 헬퍼)
├─ chain/         client.ts  relayer.ts  nonce.ts  txQueue.ts  watcher.ts  errors.ts
├─ wallets/       keystore.ts  provisioner.ts
├─ privacy/       index.ts (어댑터 바인딩)
├─ domain/
│  ├─ charge/     service.ts machine.ts routes.ts
│  ├─ payment/    service.ts machine.ts routes.ts
│  ├─ redemption/ service.ts machine.ts routes.ts
│  ├─ withdrawal/ service.ts machine.ts routes.ts
│  └─ cancel/     service.ts machine.ts branch.ts routes.ts
├─ qr/            issue.ts  verify.ts
├─ realtime/      sse.ts  outbox.ts
├─ admin/         metrics.ts audit.ts registry.ts freeze.ts report.ts recover.ts
├─ recovery/      sweep.ts
└─ lib/           idempotency.ts  errors.ts  logger.ts  auth.ts
```

### 8.2 계층 규칙

`routes` (검증·인증) → `service` (도메인 로직·트랜잭션 경계) → `machine` (상태 전이) → `chain`/`privacy` (외부 I/O).

**`service`는 외부 I/O를 직접 하지 않고 반드시 `machine`을 통해 단계를 진행한다.** 그래야 모든 단계가 DB에 기록되고 복구 스윕이 재개할 수 있다.

### 8.3 멱등성

```sql
CREATE TABLE idempotency_keys (
  caller_id     text   NOT NULL,
  key           text   NOT NULL,
  request_hash  text   NOT NULL,
  status        text   NOT NULL,   -- in_flight | done
  response_json jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  lease_token   uuid,
  PRIMARY KEY (caller_id, key)
);
```

모든 변경 API가 `idempotencyKey`를 요구한다.

- 신규 → `in_flight` 삽입 후 처리, 완료 시 `done` + 응답 저장.
- `done` 재요청 → 저장된 응답을 그대로 반환 (동일 상태 코드).
- 30초 이내의 `in_flight` 재요청 → `409 REQUEST_IN_FLIGHT`.
- 30초를 넘긴 `in_flight` lease는 새 워커가 인계한다. 변경 API가 caller/key로 결정적 entity ID를 사용하므로 새로 생성하지 않고 기존 상태머신을 재개한다.
- `request_hash` 불일치 → `422 IDEMPOTENCY_KEY_REUSED` (같은 키로 다른 내용을 보낸 경우).

### 8.4 상태머신 전이표

전이는 전부 `UPDATE ... WHERE id = $1 AND status = $expected` 형태의 낙관적 잠금이다. `rowCount === 0`이면 다른 워커가 이미 진행했다는 뜻이므로 조용히 종료한다 — **이중 실행이 구조적으로 불가능**하다.

**charges**

```
created → chain_submitted → chain_confirmed → shield_submitted → completed
   └────────────────────── failed ──────────────────────┘
```

**payments**

```
created → pb_submitted → preconfirmed → completed
   └──────────── failed ─────────────┘
```

**redemptions**

```
created → unshield_submitted → unshielded → redeem_submitted → completed
   └────────────────────── failed ──────────────────────┘
```

**withdrawals**

```
created → submitted → completed
   └──── failed ────┘
```

**cancel_requests**

```
pending_approval → approved → executing → post_shield → completed
       │              │           │
       │              │           └→ (revert) → 재분기 1회 → executing | failed
       ├→ rejected    └→ failed
       └→ expired  (타임아웃)
```

모든 전이를 `state_events(entity_type, entity_id, from, to, actor, meta, created_at)`에 append-only로 남긴다. 시연 중 문제가 나도 무슨 일이 있었는지 즉시 재구성할 수 있다.

### 8.5 복구 스윕

```ts
// 부팅 직후 1회 + 5초 주기
async function sweep() {
  for (const t of ['charges', 'payments', 'redemptions', 'withdrawals', 'cancel_requests']) {
    const stale = await db
      .selectFrom(t)
      .where('status', 'not in', TERMINAL[t])
      .where('updated_at', '<', new Date(Date.now() - 10_000))
      .forUpdate()
      .skipLocked()
      .limit(50)
      .execute();
    for (const row of stale) await resume(t, row); // 상태별 핸들러로 디스패치
  }
}
```

`resume`은 상태별로 "다음에 해야 할 일"을 재실행한다. 각 단계가 `chain_txs.id` 또는 `PbRef`로 키가 잡혀 있어 재실행이 안전하다 — 이미 제출된 트랜잭션이면 해시로 조회해 결과만 반영한다.

**이것이 기획서 §3-1의 "결제 미완료" 케이스 소멸 근거**다. 현행의 망 취소(자동 롤백)가 필요 없다: 트랜잭션은 확정되거나 미발생 둘 중 하나이고, 서버 중단은 스윕이 중단 지점부터 재개한다. `kill -9` 훈련을 테스트에 포함한다(§15.4).

### 8.6 체인 트랜잭션 큐

```
enqueue(fn, relayer) → chain_txs(queued)
  → 워커: nonce 할당 → 서명 → sent(hash 기록)
  → watcher: receipt 수신 → mined | reverted
  → 15초 미채굴 → 동일 nonce, 가스 1.25배 재제출 (attempts++)
  → reverted → revert reason 디코딩 → 도메인 에러로 매핑 → 상태머신 failed
```

revert reason은 커스텀 에러 셀렉터로 디코딩해 사용자에게 정확한 문구를 전달한다.

| 커스텀 에러                 | API 에러 코드          | 사용자 문구                                                |
| --------------------------- | ---------------------- | ---------------------------------------------------------- |
| `InsufficientBudget`        | `SUBSIDY_EXHAUSTED`    | 금일 판매가 마감되었습니다                                 |
| `InsufficientMerchantFunds` | `MERCHANT_FUNDS_SHORT` | 가맹점 정산 잔액이 부족합니다. 가맹점과 직접 협의해 주세요 |
| `TransferNotAllowed`        | `POLICY_BLOCKED`       | 정책상 허용되지 않는 거래입니다                            |
| `AccountFrozen`             | `ACCOUNT_FROZEN`       | 계정이 일시 정지되었습니다                                 |
| `NotActiveMerchant`         | `MERCHANT_INACTIVE`    | 가맹점 상태를 확인해 주세요                                |
| `RefAlreadyUsed`            | (내부)                 | — (멱등 처리, 성공으로 수렴)                               |
| `PayerNotLinked`            | (내부 500)             | 일시적인 오류 (버그 신호)                                  |

---

## 9. 데이터 모델 (Postgres DDL)

```sql
-- ── 주체 ────────────────────────────────────────────────
CREATE TYPE actor_role AS ENUM ('user','merchant','admin');

CREATE TABLE actors (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          actor_role NOT NULL,
  display_name  text NOT NULL,
  region_code   int,
  business_code int,
  status        text NOT NULL DEFAULT 'active',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE wallet_kind AS ENUM ('personal','gov');

CREATE TABLE wallets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id    uuid NOT NULL REFERENCES actors(id),
  kind        wallet_kind NOT NULL,
  address     text NOT NULL UNIQUE,
  hd_path     text NOT NULL,
  enc_key     jsonb NOT NULL,               -- {iv,tag,ciphertext,version}
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (actor_id, kind)
);

CREATE TABLE provisioning_jobs (
  actor_id    uuid PRIMARY KEY REFERENCES actors(id),
  status      text NOT NULL,                -- created|keys|registry|linked|permits|pb|funded|completed|failed
  detail      jsonb NOT NULL DEFAULT '{}',
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ── 온체인 트랜잭션 ────────────────────────────────────
CREATE TABLE chain_txs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  relayer       text NOT NULL,
  nonce         bigint,
  to_addr       text NOT NULL,
  data          text NOT NULL,
  value         numeric(78,0) NOT NULL DEFAULT 0,
  hash          text,
  status        text NOT NULL,              -- queued|sent|mined|reverted|dropped
  attempts      int  NOT NULL DEFAULT 0,
  gas_used      bigint,
  eff_gas_price numeric(78,0),
  revert_reason text,
  label         text NOT NULL,              -- charge|redeem|cancelBefore|cancelAfter|withdraw|permit|registry
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (relayer, nonce)
);

CREATE TABLE relayer_nonces (
  relayer     text PRIMARY KEY,
  next_nonce  bigint NOT NULL
);

-- ── 자산 흐름 ──────────────────────────────────────────
CREATE TABLE charges (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id       uuid NOT NULL REFERENCES actors(id),
  gross_amount   bigint NOT NULL CHECK (gross_amount > 0),
  payer_amount   bigint NOT NULL,
  subsidy_amount bigint NOT NULL,
  status         text   NOT NULL,
  onchain_ref    text   NOT NULL UNIQUE,        -- bytes32 ref
  chain_tx_id    uuid REFERENCES chain_txs(id),
  shield_ref     text,
  failure_code   text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (payer_amount + subsidy_amount = gross_amount)
);

CREATE TABLE qr_codes (
  nonce       text PRIMARY KEY,
  merchant_id uuid NOT NULL REFERENCES actors(id),
  amount      bigint,                          -- NULL = 정적 QR
  expires_at  timestamptz,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES actors(id),
  merchant_id      uuid NOT NULL REFERENCES actors(id),
  amount           bigint NOT NULL CHECK (amount > 0),
  cancelled_amount bigint NOT NULL DEFAULT 0,
  status           text   NOT NULL,
  qr_nonce         text   UNIQUE REFERENCES qr_codes(nonce),   -- 동적 QR 이중 스캔 차단
  pb_ref           text,
  preconfirmed_at  timestamptz,
  completed_at     timestamptz,
  failure_code     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (cancelled_amount <= amount)
);

CREATE TABLE redemptions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id    uuid NOT NULL REFERENCES actors(id),
  amount         bigint NOT NULL CHECK (amount > 0),
  status         text   NOT NULL,
  onchain_ref    text   NOT NULL UNIQUE,
  unshield_ref   text,
  chain_tx_id    uuid REFERENCES chain_txs(id),
  failure_code   text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE withdrawals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES actors(id),
  amount      bigint NOT NULL CHECK (amount > 0),
  status      text   NOT NULL,
  chain_tx_id uuid REFERENCES chain_txs(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ── 취소 ───────────────────────────────────────────────
CREATE TABLE cancel_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id    uuid NOT NULL REFERENCES payments(id),
  user_id       uuid NOT NULL REFERENCES actors(id),
  merchant_id   uuid NOT NULL REFERENCES actors(id),
  amount        bigint NOT NULL CHECK (amount > 0),
  status        text   NOT NULL,           -- pending_approval|approved|executing|post_shield|completed|rejected|expired|failed
  branch        text,                      -- S1|S2|S3|S4 (실행 시점 확정)
  onchain_ref   text NOT NULL UNIQUE,      -- keccak256(id)
  requested_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,      -- requested_at + CANCEL_APPROVAL_TIMEOUT_SEC
  approved_at   timestamptz,
  decided_by    uuid REFERENCES actors(id),
  pb_ref        text,
  chain_tx_id   uuid REFERENCES chain_txs(id),
  retry_count   int NOT NULL DEFAULT 0,
  failure_code  text,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
-- 소프트 홀드 계산용
CREATE INDEX cancel_pending_by_merchant
  ON cancel_requests (merchant_id) WHERE status IN ('pending_approval','approved','executing');

-- ── 부가 ───────────────────────────────────────────────
CREATE TABLE idempotency_keys (...);        -- §8.3

CREATE TABLE state_events (
  id          bigserial PRIMARY KEY,
  entity_type text NOT NULL,
  entity_id   uuid NOT NULL,
  from_status text,
  to_status   text NOT NULL,
  actor_id    uuid,
  meta        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox (                        -- SSE 팬아웃 + 재기동 복원
  id           bigserial PRIMARY KEY,
  topic        text NOT NULL,                -- merchant:{id} | user:{id} | admin
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

CREATE TABLE audit_reads (
  id         bigserial PRIMARY KEY,
  auditor    text NOT NULL,
  target     text NOT NULL,
  range_from timestamptz, range_to timestamptz,
  onchain_tx text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE latency_samples (               -- preconfirm/complete 지연 분포
  id         bigserial PRIMARY KEY,
  kind       text NOT NULL,                  -- payment_preconfirm | payment_complete | redeem | charge
  ms         int  NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

**잔액 조회 정책**: 잔액 테이블을 두지 않는다. 사용자 LCT는 `privacy.balanceOf()`, mKRW는 `krw.balanceOf()`로 **체인/풀에서 직접 읽는다**. 캐시는 5초 TTL 인메모리로만 둔다. 오프체인 잔액 원장을 별도로 유지하면 대사 문제를 다시 만들어내는 것이고, 이는 PoC 가설(원장 단일화)과 정면 배치된다. 회의록 2.4의 "OTC(별도 오프체인 원장) 방식이 아니라 지갑 단위로 자금이 저장되는 구조"와 일치한다.

---

## 10. API 명세

> ⚠️ **인증 관련 서술이 낡았다.** 데모 게이트(scrypt 로그인)가 `/health`와
> `/auth/signin`을 뺀 모든 경로를 덮고, 단건 조회는 당사자에게만 열리며,
> 운영자 페르소나는 `is_admin` 계정에만 발급된다. README의 '접근 통제'를 보라.

인증: `POST /auth/login`으로 데모 페르소나 선택 → JWT(HS256, 12h) → `Authorization: Bearer`. 실명확인·비밀번호는 PoC 범위 외.

공통 에러 포맷:

```json
{
  "error": {
    "code": "MERCHANT_FUNDS_SHORT",
    "message": "가맹점 정산 잔액이 부족합니다",
    "detail": {}
  }
}
```

### 10.1 공통 / 사용자

| Method | Path                  | 설명                                      |
| ------ | --------------------- | ----------------------------------------- |
| `POST` | `/auth/login`         | `{personaId}` → `{token, actor}`          |
| `GET`  | `/me`                 | 프로필 + 지갑 주소                        |
| `GET`  | `/me/balance`         | `{lct, mkrwPersonal}` (풀·체인 직접 조회) |
| `GET`  | `/me/history?cursor=` | 충전·결제·취소 통합 내역                  |
| `GET`  | `/me/feed`            | **SSE** — 결제 상태, 취소 결과            |

### 10.2 충전

```http
POST /charges
{ "amount": 100000, "idempotencyKey": "..." }

201 { "id":"...", "grossAmount":100000, "payerAmount":90000,
      "subsidyAmount":10000, "status":"chain_submitted" }
```

`GET /charges/:id` 로 폴링 또는 SSE 수신. 실패 시 `failure_code` 포함.

### 10.3 QR 결제

```http
GET /merchant/qr?amount=30000          # 동적 QR (5분, nonce 1회용)
GET /merchant/qr                       # 정적 QR (금액 미지정)

200 { "payload":"chak://pay?d=<base64url>", "nonce":"...", "expiresAt":"..." }
```

```http
POST /payments
{ "qrPayload":"chak://pay?d=...", "amount":30000, "idempotencyKey":"..." }
                                    # amount는 정적 QR일 때만 필수

201 { "id":"...", "merchantName":"...", "amount":30000,
      "status":"preconfirmed", "preconfirmedAt":"..." }
```

처리 순서 (§6 기술계획서 준수):

1. HMAC 서명 검증 / `exp` 만료 / nonce 미사용 / 가맹점 활성 / 사용자 동결·KYC 유효
2. `payments` 행 생성 (`created`). `qr_nonce UNIQUE` 제약이 **DB 레벨에서 이중 스캔을 차단**
3. 풀 은닉 전송 제출 (`pb_submitted`)
4. `preconfirmed` 수신 (< 1초) → 사용자에게 응답 + 가맹점 SSE 알림
5. `completed` 수신 (3~4초) → 확정

### 10.4 정산 / 출금 (가맹점)

| Method | Path                    | 본문                       | 비고                                                      |
| ------ | ----------------------- | -------------------------- | --------------------------------------------------------- |
| `POST` | `/redemptions`          | `{amount, idempotencyKey}` | unshield + redeem, 같은 블록 목표                         |
| `GET`  | `/merchant/summary`     | —                          | 미정산 LCT, 정산된 mKRW, **소프트 홀드액**, 승인 대기 N건 |
| `POST` | `/merchant/withdrawals` | `{amount, idempotencyKey}` | 정산지갑 mKRW → 개인지갑                                  |
| `GET`  | `/merchant/feed`        | —                          | **SSE** — 결제 도착, 취소 승인 요청                       |

`/redemptions`와 `/merchant/withdrawals`는 소프트 홀드를 반영한 가능액을 초과하면 `409 AMOUNT_HELD_BY_PENDING_CANCEL`로 거절한다.

### 10.5 취소 (§5)

```http
POST /refund-requests                          # 사용자. 정산 전/후 구분 없이 이 하나
{ "paymentId":"...", "amount":30000, "reason":"...", "idempotencyKey":"..." }

201 { "id":"...", "status":"pending_approval", "expiresAt":"..." }
```

**즉시 집행이 아니다.** `pending_approval`을 만들고 가맹점 승인을 기다린다.

| Method | Path                             | 설명                                                                                            |
| ------ | -------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET`  | `/refund-requests/:id/status`    | `pending_approval\|approved\|executing\|completed\|rejected\|expired\|failed` (+`failure_code`) |
| `GET`  | `/merchant/refund-approvals`     | 가맹점 승인 대기 목록                                                                           |
| `POST` | `/merchant/refund-approvals/:id` | `{approve: boolean, idempotencyKey}`                                                            |

> v1의 `GET /merchant/refund-notices`, `POST /merchant/refund-notices/:id/dispute`는 **제거**한다 — 가맹점 승인이 선행되므로 사후 이의제기 절차가 불필요하다.

### 10.6 운영자 콘솔

| Method | Path                                | 설명                                                                     |
| ------ | ----------------------------------- | ------------------------------------------------------------------------ |
| `GET`  | `/admin/metrics`                    | **I1 담보 게이지**, 거래량, 지연 분포(p50/p95/p99), 예산 잔액, 실패 건수 |
| `GET`  | `/admin/audit?target=&from=&to=`    | 복호화된 풀 거래 조회 (감사 뷰). 열람 기록 남김                          |
| `GET`  | `/admin/audit/reads`                | 감사 열람 이력                                                           |
| `POST` | `/admin/kyc`                        | `{address, expiry}` / `DELETE` = revoke                                  |
| `POST` | `/admin/merchants`                  | `{address, regionCode, businessCode}` / `PATCH` = setStatus              |
| `POST` | `/admin/freeze` · `/admin/unfreeze` | `{address}`                                                              |
| `POST` | `/admin/force-recover`              | `{from, to, amount, reason}` → freeze 후 `forceTransfer`                 |
| `POST` | `/admin/subsidy/fund`               | `{amount}`                                                               |
| `POST` | `/admin/onramp`                     | `{address, amount}` → `KRWMock.mint` (온램프 목업)                       |
| `GET`  | `/admin/report`                     | 비용 비교 리포트 (§14.3)                                                 |
| `GET`  | `/admin/feed`                       | **SSE** — 전체 이벤트 스트림 (시연 화면용)                               |

---

## 11. QR 명세

가맹점 제시형(MPM) 2종: 정적(금액 미지정) / 동적(금액·유효기간 포함).

```json
{
  "v": 1,
  "merchantId": "…",
  "amount": 30000,
  "nonce": "…",
  "exp": 1755052800,
  "sig": "HMAC-SHA256(QR_HMAC_SECRET, canonical(v,merchantId,amount,nonce,exp))"
}
```

인코딩: `chak://pay?d=<base64url(JSON)>`

- `canonical()`은 키 정렬 + 구분자 고정으로 서명 대상 바이트를 일의적으로 결정한다. 서명 검증은 `timingSafeEqual`.
- **서버가 발급하며 HMAC을 붙이므로 QR을 위조해 다른 가맹점으로 결제를 돌리는 공격(오결제)이 차단**된다.
- 동적 QR: `nonce` 1회용 (`qr_codes.nonce` PK + `payments.qr_nonce UNIQUE`), 유효기간 5분.
- 정적 QR: `nonce` 없음, `exp` 없음. 금액은 사용자가 입력. 이중 스캔 방어는 멱등성 키에만 의존한다 — 정적 QR은 반복 결제가 정상 동작이므로 nonce를 붙일 수 없다. 이 차이를 문서화한다.

**중복 결제 이중 방어**

1. 모든 변경 API가 `idempotencyKey`를 요구한다. `(caller, key)` PK라 재시도는 DB에서 무시되고 기존 응답이 반환된다.
2. 동적 QR의 `nonce`는 1회용이라, **다른 멱등성 키로 두 번 스캔해도 두 번째는 실패**한다.

---

## 12. 실시간 알림 (SSE)

```
GET /merchant/feed   Accept: text/event-stream
GET /me/feed
GET /admin/feed
```

- 이벤트: `payment.preconfirmed`, `payment.completed`, `cancel.requested`, `cancel.resolved`, `redemption.completed`, `charge.completed`, `withdrawal.completed`
- `outbox` 테이블 → 인메모리 팬아웃. 클라이언트는 `Last-Event-ID`로 재연결 시 놓친 이벤트를 복원한다.
- 15초 keepalive 코멘트(`:ka`)로 프록시 타임아웃을 방지한다.
- 취소 승인 요청도 동일 채널로 전달된다 — 가맹점 라우트는 하나의 SSE `fetch` stream만 연다.

**시연 품질 요구**: `payment.preconfirmed`가 가맹점 화면에 뜨는 시각이 사용자 화면 "결제 완료"와 체감상 동시여야 한다. 두 SSE 발행을 같은 코드 경로에서 연속 수행한다.

---

## 13. 프론트엔드

> ⚠️ **이 절은 현재 구현과 다르다.** 페르소나 선택 화면과 콘솔의 여러 칸을
> 이후 걷어냈다. 실제 화면 구성은 `apps/web/src/routes/`와 루트 README를 보라.

단일 PWA(`apps/web`)가 `/user`, `/merchant`, `/admin` 역할별 라우트를 제공한다. 데스크톱에서는 사용자·가맹점 화면을 모바일 프레임 안에 렌더링하고, 실제 모바일 뷰포트에서는 프레임을 제거한다. 시연 분리가 필요하면 한 빌드를 역할별 오리진으로 제공한다.

### 13.1 사용자 라우트 (`/user`)

| 화면          | 내용                                                                      |
| ------------- | ------------------------------------------------------------------------- |
| 로그인        | 데모 페르소나 선택                                                        |
| 홈            | LCT 잔액, 개인지갑 mKRW 잔액, 충전 버튼                                   |
| 충전          | 금액 입력 → "9만원 내고 10만원" 분해 표시 → 진행 상태                     |
| QR 스캔       | 카메라 or **QR 이미지 붙여넣기/선택** (데스크톱 시연용 필수)              |
| 결제 확인     | 가맹점명·금액 확인 → 결제                                                 |
| 결제 완료     | 1초 내 "결제 완료". `completed` 시 영수증 확정 표시                       |
| 내역          | 결제·충전·취소 목록, 항목별 취소 요청 버튼                                |
| **취소 요청** | 금액 확인 → 요청 → **"가맹점 승인 대기중"** 상태 표시 (v2 §11)            |
| **취소 결과** | 완료 / **거절·실패 시 안내 문구**("가맹점과 직접 협의해 주세요") (v2 §11) |

### 13.2 가맹점 라우트 (`/merchant`)

| 화면          | 내용                                                                      |
| ------------- | ------------------------------------------------------------------------- |
| 대시보드      | 금일 매출, 미정산 LCT, 정산된 mKRW, 취소 N건, **승인 대기 N건** (v2 §11)  |
| QR 표시       | 금액 입력 → 동적 QR 표시 / 정적 QR 탭                                     |
| 실시간 알림   | SSE 결제 도착 토스트 + 사운드                                             |
| **취소 승인** | 승인 대기 카드 목록 → 승인/거절 버튼. **취소 QR 발급 방식 폐기** (v2 §11) |
| 정산          | 금액 입력 → 즉시 정산. 소프트 홀드액 별도 표시                            |
| 출금          | 정산지갑 mKRW → 개인지갑                                                  |
| 내역          | 결제·정산·출금·취소                                                       |

**v2 §11 화면 수정 사항 반영 확인표**

| v2 요구                                                   | 반영                          |
| --------------------------------------------------------- | ----------------------------- |
| '법인지갑' → '정산 지갑' (아키텍처·지갑 구조·어드민 라벨) | ✅ 전체 문구 `정산 지갑` 통일 |
| 취소 QR 발급 방식 → 승인 대기 카드 + 승인 버튼            | ✅ 가맹점 취소 승인 화면      |
| 대시보드에 '승인 대기 N건' 추가                           | ✅                            |
| 사용자 뷰 '가맹점 승인 대기중' 상태 화면                  | ✅                            |
| 거절/실패 시 안내 문구                                    | ✅                            |

### 13.3 운영자 라우트 (`/admin`)

| 화면                   | 내용                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| **담보 불변식 게이지** | `mKRW(Exchange)` vs `LCT.totalSupply()` 실시간, 차이 0 상시 표시 (I1) |
| 거래 모니터            | 전체 이벤트 스트림, 지연 분포 p50/p95/p99                             |
| **감사 뷰**            | 계정 지정 → 복호화 조회. 열람 이력 함께 표시                          |
| 명부 관리              | KYC 등록·해제, 가맹점 등록·상태 변경 (지역·업종 코드)                 |
| 계정 동결              | freeze/unfreeze, 강제 회수                                            |
| 예산                   | 할인 예산 잔액·편성. 소진 시 충전 실패 시연                           |
| 온램프 목업            | mKRW mint                                                             |
| **비용 리포트**        | 현행 vs 토큰화 비용 비교 (§14.3)                                      |
| **정책 차단 데모**     | 미등록 주소로 직접 전송 시도 → revert 결과 표시 (§15.3)               |

### 13.4 데모 시딩

`contracts/script/Seed.s.sol` + `pnpm demo:seed` (§2.5). 규모는 **사용자 5인 로테이션 + 가맹점 4곳** 고정 (D11):

- 사용자 5명 (김민수, 이서연, 박지훈, 최유진, 정하나) — 각 개인지갑 mKRW 100만원, KYC 1년
- 가맹점 4곳 (동네슈퍼, 우리정육점, 헤어살롱, 튼튼약국) — 업종 코드 상이, 동일 지역 코드
- 할인 예산 1,000만원 편성
- 감사자 1명 (idx5), 운영자 1명 (idx1)

**로그인 화면은 5인 페르소나 스위처**다. 시연자는 사용자↔가맹점을 화면 전환으로 오가며, `pnpm demo:reset`으로 상태를 초기값(I1 = `0 == 0`)으로 되돌려 반복 시연한다. 시연 중 사용자를 바꿔야 하는 구간은 §15.5 스크립트 7~9번(취소 3종)이며, 서로 다른 사용자·가맹점 조합을 쓰면 이전 단계의 잔액 변화가 다음 단계에 간섭하지 않는다.

---

## 14. 관측 · 가설 검증 지표

PoC의 존재 이유는 기획서의 4개 가설 검증이다. 각 가설을 **측정 가능한 지표**로 내린다.

### 14.1 가설 → 지표 매핑

| 가설                                       | 지표                                                                                | 산출 방법                                              |
| ------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **H1** 정산 갭(D+1~2) 제거                 | `redemption.completed_at - created_at` p50/p95                                      | `latency_samples`. 현행 D+1~~2(연휴 4~~5영업일)와 대비 |
| **H2** 송금 수수료 절감                    | 건당 온체인 비용(원) vs 오픈뱅킹 30~~50원 / 펌뱅킹 200~~500원                       | §14.3                                                  |
| **H3** 대사 업무 소멸                      | I1 불일치 발생 건수                                                                 | 상시 게이지. **구조적으로 0**                          |
| **H4** 접근 제어·프라이버시 현행 수준 유지 | 정책 차단 네거티브 테스트 통과 수 / 익스플로러 결제 미노출 확인 / 감사 뷰 열람 성공 | §15.3                                                  |

### 14.2 `/admin/metrics` 응답

```json
{
  "collateral": { "exchangeMkrw": 12340000, "lctTotalSupply": 12340000, "delta": 0 },
  "subsidy":    { "available": 8900000, "pulledTotal": 1100000 },
  "volume":     { "charges": 42, "payments": 137, "redemptions": 21,
                  "cancels": {"completed": 5, "failed": 1} },
  "latency":    { "paymentPreconfirmMs": {"p50":410,"p95":880,"p99":1240},
                  "paymentCompleteMs":   {"p50":3200,"p95":4100,"p99":5000},
                  "redemptionMs":        {"p50":2900,"p95":3800,"p99":4400} },
  "gas":        { "byLabel": { "charge": {"n":42,"avgGasUsed":142310}, "redeem": {...} } },
  "invariants": { "I1": "ok", "I3": "ok", "lastCheckedAt": "..." }
}
```

### 14.3 비용 리포트 — 정직한 산출 (D9)

**데브넷 가스는 사실상 무료다** (baseFee 251 wei). "건당 1~2원"을 데브넷에서 직접 측정할 수는 없다. 측정 가능한 것은 **`gasUsed`** 이고, 원화 환산은 가정값을 곱한 모델이다. 리포트에 가정값을 명시 노출한다.

```
건당 온체인 비용(원) = gasUsed(측정) × 가정_가스가격(gwei) × 1e-9 × 가정_ETH_KRW
```

`/admin/report` 응답 구조:

```json
{
  "assumptions": {
    "gasPriceGwei": 0.001,
    "ethKrw": 4500000,
    "openBankingFeeKrw": 40,
    "firmBankingFeeKrw": 350,
    "note": "데브넷 가스는 무료에 가까워 gasUsed만 측정값이며 원화 환산은 가정 기반"
  },
  "measured": {
    "chargeGasUsed": 142310,
    "redeemGasUsed": 98220,
    "cancelBeforeGasUsed": 76540,
    "cancelAfterGasUsed": 91180
  },
  "perTxKrw": {
    "charge": 0.64,
    "redeem": 0.44,
    "current_openbanking": 40,
    "current_firmbanking": 350
  },
  "annualModel": {
    "inputs": { "settlementsPerYear": 1200000, "chargesPerYear": 1200000 },
    "current": { "chargeFeeKrw": 48000000, "settlementFeeKrw": 420000000, "totalKrw": 468000000 },
    "tokenized": { "chargeFeeKrw": 768000, "settlementFeeKrw": 528000, "totalKrw": 1296000 },
    "savingKrw": 466704000,
    "savingPct": 99.72
  }
}
```

`annualModel.inputs`는 콘솔에서 **조정 가능한 슬라이더**로 노출한다 — **연간 충전 건수**와 **연간 정산 건수** 두 개다. 기획서 §2가 지적한 "정산 이체 건수를 알면 비용 절감 효과 계산 가능"에 대한 답이다 — 조폐공사가 실제 건수를 넣으면 즉시 자기 숫자를 볼 수 있다.

> 정산 건수는 **가맹점 수 × 정산일**로 유도하지 않고 직접 입력받는다: 현행은 그 곱만큼 이체가 발생하지만, 토큰화 후에는 **가맹점이 원할 때만** 정산하므로 건수가 가맹점 명부에서 따라 나오지 않는다. 모델은 양쪽에 같은 건수를 적용하는 보수적 가정이며, 절감은 건당 단가(350원→0.44원)에서 나온다 — 실제로는 건수 감소분이 더해진다.

---

## 15. 테스트 전략

### 15.1 컨트랙트 단위 테스트 (Foundry)

```
KYCRegistry:        만료 자동 실효 / revoke 즉시 / 권한 없는 호출 revert
MerchantRegistry:   상태 전이 / isActive 정확성
LCT hook:           mint→KYC검사 / burn→가맹점검사 / 금고·풀 허용
                    freeze 시 전 경로 차단 / paused / forceTransfer는 훅 우회
Exchange.charge:    분해 정확성(내림+나머지) / 예산소진 revert / linkedPayer 불일치 revert
                    미KYC recipient revert / ref 재사용 revert
Exchange.redeem:    미등록 가맹점 revert / 소각+지급 원자성
cancelBeforeRedeem: burn+mint 순효과 / totalSupply 불변 / ref 멱등
cancelAfterRedeem:  잔액부족 InsufficientMerchantFunds / 성공 시 담보 증가
SubsidyTreasury:    Exchange 외 호출 revert / 예산 초과 revert
```

### 15.2 불변식 테스트 (Foundry invariant)

```solidity
// test/invariant/CollateralInvariant.t.sol
function invariant_collateralEqualsSupply() public {
    assertEq(krw.balanceOf(address(exchange)), lct.totalSupply());
}
function invariant_noLctInPersonalWallets() public {
    for (uint i; i < personalWallets.length; i++)
        assertEq(lct.balanceOf(personalWallets[i]), 0);
}
```

핸들러가 `charge`/`redeem`/`cancel*`/`withdraw`를 랜덤 순서·랜덤 금액으로 호출한다. `runs = 1000, depth = 50`.

### 15.3 정책 네거티브 테스트 — H4의 증거물

기획서 §5.1의 위반 시나리오를 **하나씩 테스트로 박아** 차단을 증명한다. 시연에서 콘솔의 "정책 차단 데모" 화면으로 그대로 보여준다.

| 시나리오         | 테스트                                   | 기대                                         |
| ---------------- | ---------------------------------------- | -------------------------------------------- |
| 실명제 붕괴      | KYC 없는 주소로 LCT 전송                 | `TransferNotAllowed` revert                  |
| 미가맹 업소 수취 | `Suspended` 가맹점으로 전송              | `TransferNotAllowed` revert                  |
| 2차 시장 (DEX)   | 임의 컨트랙트로 LCT 전송                 | `TransferNotAllowed` revert                  |
| 깡 (현금화 경로) | Exchange 외 경로로 mKRW 획득 시도        | 경로 부재 — `redeem`만이 유일                |
| 백엔드 우회      | 사용자 EOA가 직접 LCT 전송 트랜잭션 제출 | 시퀀서 정책 거부 + 훅 revert (**이중 차단**) |
| 풀로 도피        | 풀 출금(unshield) → 미등록 주소          | 훅 revert (풀도 정책 밖으로 못 나감)         |
| 계정 동결        | freeze 후 결제·풀출금·정산               | 전 경로 revert                               |
| 개인지갑에 LCT   | 개인지갑으로 LCT 전송                    | `TransferNotAllowed` revert (I2)             |

프라이버시 측 증거물:

- 결제 1건 실행 후 **익스플로러에서 해당 결제가 조회되지 않음**을 화면으로 확인
- 같은 결제를 **감사 뷰에서는 평문으로 조회 가능**함을 확인
- 가맹점 정산 지갑 주소를 익스플로러에 넣어도 **매출 내역이 안 보임**을 확인 (기획서 §4.1의 핵심 위협)

### 15.4 통합 · 카오스 테스트

| 항목                   | 방법                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| API E2E 시연 시나리오  | `apps/api/src/scripts/e2e.ts`. 충전→결제→정산→출금 + 취소 S1~S4 + 동시 부분취소                    |
| 브라우저 E2E           | Playwright desktop/mobile로 역할별 PWA 경계 smoke test                                             |
| **서버 강제종료 훈련** | `CHAOS_FAILPOINT` 8개 외부효과/DB커밋 창에서 SIGKILL 가능. 자동 재기동 매트릭스는 후속 CI 항목     |
| 중복 결제              | 같은 동적 QR 2회 스캔(다른 멱등키) → 2번째 실패                                                    |
| 멱등성 재시도          | 같은 멱등키 10회 병렬 → 1건만 생성, 동일 응답                                                      |
| 취소 경합              | 취소 `pending_approval` 중 가맹점 정산 → 소프트 홀드로 차단 확인 / 홀드 off 시 재분기 확인         |
| nonce 경합             | 릴레이어 1개로 50건 동시 요청 → nonce 갭·중복 없음                                                 |
| 어댑터 등가성          | 실제 PB stack에서 충전→shield→결제→취소 S1~S4→unshield→redeem→감사까지 **66/66 통과** (2026-08-12) |
| 예산 소진              | 예산 < 요청 → 충전 실패 + "판매 마감" 문구                                                         |

### 15.5 시연 리허설 스크립트

> ⚠️ **이 스크립트는 그대로 수행할 수 없다.** 1단계(페르소나 선택)와 10단계
> (정책 차단 데모)가 참조하는 화면이 없다. 시연 절차는 루트 README를 따르라.

3주차에 확정. 소요 12분 목표.

1. 콘솔에서 사용자·가맹점 등록 (실명확인 목업) — 30초
2. 충전: 9만원 → 10만원 LCT. 담보 게이지 증가 확인 — 1분
3. 결제: QR 스캔 → 1초 내 양쪽 화면 반응 — 1분
4. **익스플로러 확인: 결제가 보이지 않는다** — 1분 ★
5. **감사 뷰: 같은 결제를 평문 조회, 열람 이력 기록** — 1분 ★
6. 정산: 가맹점이 즉시 정산 (D+0) — 1분
7. 취소 S1: 요청 → 가맹점 승인 → 즉시 원복 — 1.5분
8. 취소 S3: 정산 후 취소 → mKRW 차감 — 1.5분
9. 취소 실패: 잔액 부족 → 직접 협의 안내 — 1분
10. **정책 차단 데모: 8개 위반 시나리오 일괄 실행** — 1.5분 ★
11. 서버 강제종료 → 재기동 복구 — 1분 ★
12. 비용 리포트: 조폐공사 실제 숫자 입력 — 1분 ★

★ = PoC 차별 포인트. 여기서 시간을 쓴다.

---

## 16. 미확정 사항 (협의 필요)

| #          | 항목                                  | 필요 결정                                                                                                                                      | 담당     | 시한  |
| ---------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----- |
| ~~**Q0**~~ | ~~시퀀서 정책이 sender-gating인지~~   | **✅ 해소 (2026-07-30)** — sender-gating 확정. D1/D2 그대로 성립, 허용 목록 확장 불필요 (§2.2)                                                 | 토스     | 완료  |
| **Q1**     | 가맹점 승인 타임아웃                  | v2 §5 미정. 제안: 5분(시연) / 운영 24시간                                                                                                      | 조폐공사 | 1주차 |
| **Q2**     | 부분 취소 시연 포함 여부              | 구현은 이미 지원. 시연 범위 결정                                                                                                               | 양측     | 1주차 |
| **Q3**     | 정산 소프트 홀드 채택                 | D6. 권장: 채택 (담보금 아님을 명확히)                                                                                                          | 조폐공사 | 1주차 |
| **Q4**     | 정산 후 잔액 부족 시 사용자 안내 문구 | v2 §11 미정                                                                                                                                    | 조폐공사 | 2주차 |
| **Q5**     | 충전 한도 (월/1회)                    | 현행 지역화폐엔 월 한도 존재. PoC 반영 여부                                                                                                    | 조폐공사 | 1주차 |
| ~~**Q6**~~ | ~~Privacy Boost SDK 표면~~            | **✅ 해소 (2026-08-12)** — SDK rc.6 실제 shield/send/unshield/preconfirm/audit 및 relayed shield 검증. API-secret bootstrap 제약은 §7.3에 명시 | PB 팀    | 완료  |
| **Q7**     | 감사자 주체                           | 조폐공사 / 지자체 / 감사기관 중 시연에 등장할 주체                                                                                             | 조폐공사 | 2주차 |
| **Q8**     | 지역·업종 코드 강제 수준              | PoC는 기록만. 훅 강제까지 갈지                                                                                                                 | 조폐공사 | 2주차 |
| **Q9**     | 데모 형태                             | 웹 3화면 확정 여부 (회의록: 앱 아님, 추후 논의)                                                                                                | 양측     | 1주차 |
| **Q10**    | 비용 모델 입력값                      | 연간 정산 건수, 연간 충전 건수 — 리포트 정확도가 여기 달림                                                                               | 조폐공사 | 3주차 |

**Q0과 Q6은 해소되었다.** 남은 PB 관련 조건은 목표 환경의 TEE·프루버·인덱서
운영 검증과 rc.6 이후 SDK에서 API-secret bootstrap 표면이 제공되는지 확인하는
배포 과제이며, 애플리케이션 아키텍처 미확정 사항은 아니다.

---

## 17. 개발 계획 (3주)

타임라인: 7/27–31 착수 → 8/10–14 개발 완료 → 8/17–21 테스트. 대외 커뮤니케이션은 9월 완료로 버퍼.

### 17.1 트랙 분리

| 트랙                 | 범위                                                    |
| -------------------- | ------------------------------------------------------- |
| **A. 컨트랙트**      | 6종 + 테스트 + 불변식 + 배포 스크립트                   |
| **B. 체인 인프라**   | 키스토어, 릴레이어, nonce, txQueue, watcher, 프로비저닝 |
| **C. 도메인 백엔드** | 상태머신 5종, API, QR, SSE, 복구 스윕                   |
| **D. 프라이버시**    | PB 환경 구축, Mock 어댑터, 실어댑터 교체, 감사 뷰       |
| **E. 프론트**        | 통합 PWA + 사용자·가맹점·운영자 라우트                  |

### 17.2 주차별

**W1 (7/28–8/1) — 기반**

- ~~D+1: Q0 검증~~ → **완료. sender-gating 확정 (§2.2)**
- ~~D+1: 컨트랙트 6종 구현·테스트~~ → **완료. 현재 65 테스트 통과(1000×50 invariant 포함)**
- A: 컨트랙트 6종 구현 + 단위 테스트 + 데브넷 배포
- B: 키스토어 / 릴레이어 / nonce / txQueue / watcher
- C: DB 스키마 + 마이그레이션, 멱등성, 충전·결제·정산 상태머신
- D: **Mock 어댑터 완성** (C 언블록) + PB 환경 구축 착수 (병행)
- E: 통합 PWA 스캐폴딩 + 사용자 홈/충전 화면
- **W1 종료 게이트**: Mock 어댑터로 충전→결제→정산 E2E가 데브넷에서 통과

**W2 (8/4–8/8) — 취소와 통합**

- A: 불변식 테스트, 정책 네거티브 테스트 8종
- B: 프로비저닝 상태머신, permit 3종, 복구 스윕
- C: 취소 상태머신(S1~S4), 승인 게이트, 소프트 홀드, SSE, 출금, admin API
- D: **PB 실어댑터 교체 완료**, Mock/PB 감사 뷰 완료
- E: 가맹점 앱(QR·알림·승인), 사용자 취소 플로우, 콘솔
- **W2 종료 게이트**: 취소 4분기는 Mock에서 동작. PB 핵심 흐름 실연동 완료

**W3 (8/11–8/15) — 검증과 다듬기**

- 카오스 테스트 (`kill -9` 매트릭스), 경합 테스트
- 비용 리포트, 지연 분포 측정
- 정책 차단 데모 화면, 익스플로러/감사 뷰 대조 화면
- 시연 스크립트 확정 + 리허설 2회
- **W3 종료 게이트**: 12분 시연 무중단 완주

**W4 (8/18–8/22) — 테스트 주차**

- 조폐공사 시연 → 피드백 반영 (회의록 합의: 선구축 → 시연 → 반영 반복)

### 17.3 크리티컬 패스와 리스크

```
Q0 검증 ──→ 컨트랙트 배포 ──→ Mock E2E ──→ 취소 상태머신 ──→ 시연
                                  ↑
PB 환경 구축 ──────── PB 실어댑터 ─┘   (완료; 운영 환경 검증은 배포 gate)
```

| 리스크                        | 영향                         | 완화                                                                       |
| ----------------------------- | ---------------------------- | -------------------------------------------------------------------------- |
| PB 운영 환경 구축 지연        | 프라이버시가 PoC 차별 포인트 | 검증된 PB adapter를 유지하고 Mock 프로파일로 비-PB 회귀 테스트를 독립 실행 |
| ~~Q0이 sender-gating이 아님~~ | —                            | **해소됨** — sender-gating 확정 (§2.2)                                     |
| preconfirm 1초 미달           | 핵심 UX 주장 약화            | 실측 후 UX 2단 표현으로 조정, p50/p95 정직하게 공개                        |
| 취소 경합                     | 시연 중 예상외 실패          | 소프트 홀드 기본 on                                                        |

---

## 18. 부록 — 자산 흐름 요약

```
[충전]  개인지갑 -90,000 mKRW ┐
        할인예산 -10,000 mKRW ┴→ Exchange +100,000 mKRW / 지자체지갑 +100,000 LCT  (1 tx)
                                → shield: LCT를 풀로 예치                            (1 tx)

[결제]  풀 내부 은닉 전송: 사용자 -30,000 / 가맹점 +30,000                          (0 온체인 노출)
        preconfirmed < 1초  →  completed 3~4초  = 정산 확정

[정산]  unshield: 가맹점 정산지갑 +30,000 LCT (공개, 훅 통과)                        (1 tx)
        redeem: 30,000 LCT 소각 → +30,000 mKRW                                       (1 tx)

[출금]  정산지갑 mKRW → 개인지갑 (일반 전송). 이후 지자체 통제권 상실                (1 tx)

[취소]  가맹점 승인 후 자금 소재별
        S1 풀 내부 역전송 (권장 경로, 온체인 0)
        S2 cancelBeforeRedeem + 재shield
        S3 cancelAfterRedeem  + 재shield  (mKRW 차감)
        S4 처리 불가 → 실패, 직접 협의
```

**모든 경로에서 `mKRW.balanceOf(Exchange) == LCT.totalSupply()` 가 성립한다.**
