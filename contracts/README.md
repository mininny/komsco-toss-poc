# 컨트랙트

지역사랑상품권 토큰화 PoC의 온체인 부분이다. 6개 컨트랙트, 668줄.

전체 시스템 설명은 저장소 루트의 [README.md](../README.md), 상세 명세는
[docs/implementation-spec.md](../docs/implementation-spec.md) §4에 있다.

## 무엇이 있나

| 파일                         | 역할                                                            |
| ---------------------------- | --------------------------------------------------------------- |
| `ChakExchange.sol`           | 금고. 충전·정산·취소가 일어나는 유일한 자리이며 담보를 보관한다 |
| `LocalCurrencyToken.sol`     | 지역화폐(LCT). 모든 전송이 정책 훅을 통과한다                   |
| `KRWMock.sol`                | 원화 스테이블코인 목업 (1코인 = 1원, 소수점 0자리)              |
| `KYCRegistry.sol`            | 실명확인 명부 — 유효기간이 있다                                 |
| `MerchantRegistry.sol`       | 가맹점 명부 — 지역·업종 코드와 상태                             |
| `SubsidyTreasury.sol`        | 할인 예산. Exchange만 끌어 쓸 수 있다                           |
| `interfaces/IRegistries.sol` | 위 셋을 Exchange·토큰이 보는 최소 인터페이스                    |

## 지켜야 하는 것

**I1 — 담보 == 발행량.** `krw.balanceOf(exchange) == lct.totalSupply()`

진입점 4개(`charge`, `redeem`, `cancelBeforeRedeem`, `cancelAfterRedeem`)가 전부
양변을 같은 양만큼 움직인다. 배포 직후 `0 == 0`에서 시작하므로 등호가 유지된다.
`test/invariant/`가 1000회 × 50단계 퍼즈와 결정론적 8단계 시나리오 양쪽으로 확인한다.

여기에는 단서가 하나 붙는다. 등호가 "영원히" 성립하는 것은 `KRWMock`이 금고로
들어오는 입금을 Exchange와 Treasury로 제한하기 때문이다(`KRWMock.sol:45-63`).
표준 ERC-20이라면 누구든 금고에 1원을 보내 등호를 깰 수 있다. 실제 스테이블코인을
쓸 때는 "담보 >= 발행량"으로 약화되거나, 별도의 잔여분 회수 경로가 필요하다.

**I2 — 개인지갑에는 LCT가 없다.** 전송 정책 훅(`_update`)이 KYC 사용자 지자체지갑,
활성 가맹점, 프라이버시 풀, 릴레이어, Exchange 외에는 전부 막는다. 풀에서 나오는
인출도 같은 훅을 지나므로, 풀 안으로 숨어도 정책 밖으로 빠져나갈 수 없다.

## 권한

| 역할            | 쥐는 곳           | 할 수 있는 일                         |
| --------------- | ----------------- | ------------------------------------- |
| `DEFAULT_ADMIN` | 배포 키           | 배선(setExchange 등), 역할 부여·회수  |
| `OPERATOR_ROLE` | 운영자 키         | 명부 등록, 동결, 예산 편성, 강제 회수 |
| `RELAYER_ROLE`  | 백엔드 릴레이어   | Exchange 진입점 4개                   |
| `EXCHANGE_ROLE` | Exchange 컨트랙트 | LCT 발행·소각                         |

`EXCHANGE_ROLE`은 `setExchange`가 부여하며, 교체하면 옛 주소에서 회수된다.

## 배포 순서

배선에 의존 관계가 있어 순서가 정해져 있다. `script/Deploy.s.sol`이 이대로 한다.

1. `KRWMock`, `KYCRegistry`, `MerchantRegistry`
2. `LocalCurrencyToken` (두 명부를 immutable로 받는다)
3. `SubsidyTreasury` (mKRW를 받는다)
4. `ChakExchange` (위 전부를 받는다)
5. 배선 — `lct.setExchange`, `setPrivacyPool`, `setPrivacyRelayer`, `setAuditor`,
   `treasury.setExchange`, `krw.setCollateralPolicy`, `exchange.grantRole(RELAYER_ROLE, …)`

`krw.setCollateralPolicy`는 한 번만 부를 수 있다.

## 명령

```bash
forge build
forge test                  # 86개
forge test -vvv             # 실패 시 트레이스까지
forge coverage
forge fmt --check           # CI가 확인한다

# 저장소 루트에서
pnpm contracts:test
pnpm contracts:deploy       # RPC_URL·DEPLOYER_PK 필요
pnpm contracts:verify-policy  # 살아 있는 데브넷에 대고 정책을 다시 확인한다
pnpm abi:sync               # out/ 의 ABI를 packages/shared로 옮긴다
```

## 테스트 구성

| 경로                        | 확인하는 것                                                      |
| --------------------------- | ---------------------------------------------------------------- |
| `test/unit/`                | 충전 분해·정산·취소 4분기, 명부, 권한 경계(무엇이 **안** 되는가) |
| `test/policy/`              | 전송 훅 — 막히는 경로와 허용되는 경로를 1:1로                    |
| `test/invariant/`           | I1을 퍼즈와 결정론 시나리오 양쪽에서                             |
| `script/VerifyPolicy.s.sol` | 같은 시나리오를 살아 있는 데브넷 상태에 대고 다시                |

`foundry.toml`은 `fail_on_revert = false`이고 Handler가 호출을 `try/catch`로 감싼다.
따라서 퍼즈 출력의 "Reverts: 0"은 성질이 아니라 그렇게 세도록 만든 결과다 — 실제
보장은 매 단계 뒤에 I1을 단언하는 결정론 테스트 쪽이 준다.
