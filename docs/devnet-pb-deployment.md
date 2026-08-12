# toss-0 데브넷 배포 — Privacy Boost 연동 준비

PB 연동용으로 새로 배포한 컨트랙트와 계정 목록입니다. **기존 데모가 쓰던 구
배포는 그대로 살아 있습니다** — 이 배포는 `.env.devnet-pb` 프로필로 분리했고
`.env`는 건드리지 않았습니다.

배포 시각 기준 블록 1,707,334 · 배포자 idx0 · `Deploy.s.sol` + `Seed.s.sol` 완료.

## 체인

| | |
|---|---|
| RPC | `https://toss-0.optimism.io/rpc` |
| chainId | `420120181` |
| 니모닉 | `test test test test test test test test test test test junk` (anvil 기본) |

## 컨트랙트 (신규 배포)

| 컨트랙트 | 주소 |
|---|---|
| KRWMock (원화 스테이블코인 목업) | `0x33E45b187da34826aBCEDA1039231Be46f1b05Af` |
| KYCRegistry | `0x0c626FC4A447b01554518550e30600136864640B` |
| MerchantRegistry | `0xA21DDc1f17dF41589BC6A5209292AED2dF61Cc94` |
| **LocalCurrencyToken (LCT)** | **`0x2A590C461Db46bca129E8dBe5C3998A8fF402e76`** |
| SubsidyTreasury | `0x158d291D8b47F056751cfF47d1eEcd19FDF9B6f8` |
| ChakExchange | `0x2F54D1563963fC04770E85AF819c89Dc807f6a06` |

배선 확인: `LCT.exchange()` = Exchange ✓, 할인율 1000bps ✓, 예산 10,000,000 ✓,
I1 담보 0 == 발행 0 ✓.

## 시퀀서 허용 목록이 **필요한** 계정 (6개)

트랜잭션을 제출하는 주소는 이 여섯뿐입니다 (spec D1/D2).

| idx | 역할 | 주소 | 하는 일 |
|---|---|---|---|
| 0 | deployer | `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` | 배포·롤 부여. 이후 유휴 |
| 1 | operator | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` | KYC·가맹점 명부·동결·예산·온램프 |
| 2 | relayer A | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` | 충전·정산·출금·permit 제출 |
| 3 | relayer B | `0x90F79bf6EB2c4f870365E785982E1f101E93b906` | 취소 처리 (별도 nonce 레인) |
| 4 | privacy pool / pb relayer | `0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65` | 풀 입출금. **PB 모드에서는 예치 릴레이 제출자** |
| 5 | auditor | `0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc` | 감사 열람 기록(AuditReadLogged) |

## 허용 목록이 **필요 없는** 계정 (18개)

사용자·가맹점 지갑은 토큰만 보유하고 **트랜잭션을 제출하지 않습니다**. 가스도
필요 없습니다. (PB 예치도 릴레이어가 대신 제출하는 것을 로컬 스택에서 실측했습니다.)

### 사용자 5인 — KYC 등록 완료, linkedPayer 연결 완료

| 이름 | idx | 개인지갑 (mKRW 보유) | 지자체지갑 (은닉잔액 보유) |
|---|---|---|---|
| 김민수 | 10/11 | `0xBcd4042DE499D14e55001CcbB24a551F3b954096` | `0x71bE63f3384f5fb98995898A86B02Fb2426c5788` |
| 이서연 | 12/13 | `0xFABB0ac9d68B0B445fB7357272Ff202C5651694a` | `0x1CBd3b2770909D4e10f157cABC84C7264073C9Ec` |
| 박지훈 | 14/15 | `0xdF3e18d64BC6A983f673Ab319CCaE4f1a57C7097` | `0xcd3B766CCDd6AE721141F452C550Ca635964ce71` |
| 최유진 | 16/17 | `0x2546BcD3c84621e976D8185a91A922aE77ECEc30` | `0xbDA5747bFD65F08deb54cb465eB87D40e51B197E` |
| 정하나 | 18/19 | `0xdD2FD4581271e230360230F9337D5c0430Bf44C0` | `0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199` |

### 가맹점 4곳 — 명부 등록(Active) 완료

| 이름 | idx | 개인지갑 | 정산지갑 (매출 수령) |
|---|---|---|---|
| 동네슈퍼 | 20/21 | `0x09DB0a93B389bEF724429898f539AEB7ac2Dd55f` | `0x02484cb50AAC86Eae85610D6f4Bf026f30f6627D` |
| 우리정육점 | 22/23 | `0x08135Da0A343E492FA2d4282F2AE34c6c5CC1BbE` | `0x5E661B79FE2D3F6cE70F5AAC07d8Cd9abb2743F1` |
| 헤어살롱 | 24/25 | `0x61097BA76cD906d2ba4FD106E757f7Eb455fc295` | `0xDf37F81dAAD2b0327A0A50003740e1C935C70913` |
| 튼튼약국 | 26/27 | `0x553BC17A05702530097c3677091C5BB47a3a7931` | `0x87BdCE72c06C21cd96219BD8521bDF1F42C78b5e` |

> 런타임 계정 생성(`POST /personas`)은 idx 28부터 이어서 파생합니다. 이들도
> 허용 목록이 필요 없습니다.

## PB 서버 쪽에서 해 주셔야 하는 것

1. **TokenRegistry에 LCT 등록**
   `register(TOKEN_TYPE_ERC20, 0x2A590C461Db46bca129E8dBe5C3998A8fF402e76, 0)`
   → 반환되는 `tokenId`를 알려주세요 (어댑터 설정에 필요).
2. **AuditGateway에 감사자 등록** — `0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc`
   미등록 시 감사 조회가 `Address is not a registered auditor`로 실패합니다.
3. **앱 등록** — `appId` 발급 (로컬에서는 `setup-auth-apps.sh`가 생성).
4. **주소 공유** — toss-0에 배포된 PB의 `poolAddress`, `relayAddress`,
   `auditGatewayAddress`, `tokenRegistryAddress`, `teePublicKey`
   (로컬에서는 `GET /api/v1/info`가 전부 돌려줍니다).
5. **PB 릴레이어 허용 목록** — 에폭·인출 제출용. 이미 화이트리스트되어 있다고
   전달받았습니다.

## PB 배포 후 우리 쪽에서 실행할 것

현재는 mock 모드 기준으로 idx4를 가리키고 있습니다.

```
LCT.privacyPool()    0x15d34AAf…6A65   →  PB pool 주소로 변경
LCT.privacyRelayer() 0x15d34AAf…6A65   →  예치를 제출할 릴레이어로 변경
LCT.auditor()        0x9965507D…A4dc   →  그대로
```

```bash
cast send $ADDR_LCT 'setPrivacyPool(address)'    <PB_POOL>  --private-key $DEPLOYER_PK
cast send $ADDR_LCT 'setPrivacyRelayer(address)' <RELAYER>  --private-key $DEPLOYER_PK
```

`privacyRelayer`는 **LCT를 잠시 보유하는 주소**여야 합니다. 어댑터
(`apps/api/src/privacy/pb.ts`)는 `pbRelayer`(idx4)로 예치를 제출하므로 기본값은
idx4입니다. PB 릴레이어가 별도로 이 우회를 필요로 한다면 훅이 주소 하나가 아니라
**집합**을 받아야 하며, 이는 컨트랙트 수정 사항입니다.

## 주의

- 이 배포는 **비어 있는 상태**입니다(I1 0/0). 사용자 mKRW 온램프와 예산 편성은
  `Seed.s.sol`이 이미 수행했고, 충전·결제는 아직 없습니다.
- 기존 데모(`.env`, DB `chak`)는 **구 컨트랙트**를 계속 씁니다. 전환하려면
  `ENV_FILE=.env.devnet-pb`로 API를 띄우고 `pnpm demo:seed`를 새 DB에 실행하세요.
- `.env.devnet-pb`에는 개인키가 들어 있어 `.gitignore` 대상입니다.
