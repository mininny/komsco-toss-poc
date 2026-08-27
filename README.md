# 지역사랑상품권 QR Pay 토큰화 PoC

기획서의 PoC를 구현한 저장소입니다. 프라이버시 계층은 어댑터 두 개로 나뉩니다.
개발 기본값은 Mock이고, `PRIVACY_ADAPTER=pb`에서는 Privacy Boost의 SDK·인덱서·
릴레이·AuditGateway를 실제로 씁니다. 설계 근거와 상세 명세는
[`docs/implementation-spec.md`](docs/implementation-spec.md)에 있습니다.

## 실행 (개발)

```bash
pnpm install
pnpm local:up              # anvil + 컨트랙트 배포 + .env.local 생성
pnpm db:up                 # Postgres 16 (:5433)
pnpm demo:seed             # DB 페르소나·지갑 등록
pnpm dev                   # API(:3001) + 앱(:5180)
```

API는 컨트랙트 주소·키·DB 주소를 전부 환경변수로 받습니다. 하나라도 비어 있으면
`missing env: RPC_URL`처럼 알리고 기동하지 않습니다. 위 순서대로 실행하면
`local:up`이 `.env.local`을 만들어 주므로 따로 채울 값은 없습니다. 데브넷이나 배포
환경을 직접 구성한다면 [`.env.example`](.env.example)을 복사해 쓰십시오. 필요한 값과
용도가 모두 그 파일에 있습니다.

브라우저에서 여는 주소는 `http://localhost:5180` 하나입니다.

| 경로        | 화면                                         |
| ----------- | -------------------------------------------- |
| `/`         | 역할 선택                                    |
| `/user`     | 사용자 앱                                    |
| `/merchant` | 가맹점 앱                                    |
| `/admin`    | 운영자 콘솔                                  |
| `/stage`    | 사용자·가맹점을 한 화면에 (운영자 콘솔 토글) |

프런트는 같은 오리진의 `/api`를 호출하고 개발 서버가 백엔드로 프록시하므로,
휴대폰에서 열어도 기기별 설정이 필요 없습니다.

## 구성

|            |                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------ |
| 체인       | OP Stack 데브넷 `toss-0`, chainId 420120181, 1초 블록                                            |
| 컨트랙트   | `KRWMock` `KYCRegistry` `MerchantRegistry` `LocalCurrencyToken` `SubsidyTreasury` `ChakExchange` |
| 백엔드     | Fastify + Postgres, 상태머신 5종과 복구 스윕                                                     |
| 프라이버시 | `PrivacyPort` + Mock/PB 어댑터                                                                   |
| 프런트     | 단일 PWA (`apps/web`)                                                                            |

시드 데이터는 사용자 5인과 가맹점 4곳입니다. 지갑 18개를 데브넷 니모닉
index 10–27에서 파생하며, 사용자·가맹점 지갑은 토큰만 보유하고 트랜잭션은
제출하지 않습니다. 승인은 EIP-2612 `permit`으로 받고 제출은 허용 목록 안의
릴레이어가 대행합니다 (spec D1/D2).

세 앱 모두 페르소나를 고르는 화면이 없어, 게이트를 지나면 각 역할의 첫
페르소나(`김민수`, `동네슈퍼`, `조폐공사 운영자`)로 바로 열립니다.
`pnpm demo:reset`으로 초기 상태를 되돌려 반복 시연할 수 있습니다.

### 핵심 불변식

| ID  | 내용                                            | 확인 위치                                          |
| --- | ----------------------------------------------- | -------------------------------------------------- |
| I1  | `mKRW.balanceOf(Exchange) == LCT.totalSupply()` | `/admin/metrics` · Foundry invariant · E2E 매 단계 |
| I2  | 개인 지갑에는 LCT가 존재할 수 없다              | 전송 훅                                            |
| I3  | 풀 보유량 == 은닉 잔액 합                       | `/admin/metrics`                                   |
| I4  | 누적 보조금 == 충전액의 할인율 몫               | Foundry invariant                                  |

I1이 "대사 업무 소멸" 가설을 뒷받침하는 온체인 증거입니다. `KRWMock`은 Exchange로의
임의 직접 입금을 막고 charge/cancel과 SubsidyTreasury 경로만 허용하므로, 일반 ERC-20
donation으로 이 등호를 깨뜨릴 수 없습니다.

## 접근 통제

### 데모 게이트

가입 화면은 없고, 계정은 운영자가 CLI로 미리 만든 것만 존재합니다. 첫 방문자는
역할 선택 화면 대신 로그인 화면을 봅니다.

```bash
pnpm users add 홍길동            # 비밀번호를 생성해 한 번만 출력
pnpm users list
pnpm users remove 홍길동          # 즉시 접속 차단

pnpm users grant 홍길동           # 운영자 콘솔 열람 허용
pnpm users revoke 홍길동          # 운영자 권한만 회수 (계정은 유지)
```

배포된 RDS를 대상으로 할 때는 DB 주소만 바꿔 끼웁니다.

```bash
DATABASE_URL="$(node scripts/deploy-aws.mjs --profile sandbox \
  --region ap-northeast-1 --print-db-url)" \
  ENV_FILE=.env.devnet-pb pnpm users add 홍길동
```

게이트 검사는 서버에서 이뤄집니다. `/health`와 로그인을 뺀 모든 API가
`x-chak-gate` 토큰을 요구하므로 프런트를 우회해 `curl`로 호출해도 401이 돌아오고,
가입 경로는 서버에도 없어 404입니다.

```bash
curl localhost:3001/personas
# {"error":{"code":"AUTH_REQUIRED", ...}}   HTTP 401
```

| 항목      | 값                                                  |
| --------- | --------------------------------------------------- |
| 계정 저장 | `app_users` 테이블, 비밀번호는 scrypt 해시(N=16384) |
| 계정 발급 | `pnpm users add` (`apps/api/src/scripts/users.ts`)  |
| 토큰      | JWT 7일, `x-chak-gate` 헤더                         |
| 시도 제한 | 같은 IP·아이디 조합으로 15분 10회 실패 시 429       |
| 운영자    | `app_users.is_admin`, `pnpm users grant`로만 부여   |

비밀번호는 해시로만 저장하므로 발급 시 출력된 값을 놓치면 다시 볼 수 없습니다.
잃어버리면 `remove` 후 `add`로 재발급합니다.

### 운영자 권한

사용자·가맹점 페르소나에는 비밀번호가 없습니다. "김민수로 사서 동네슈퍼로
받는다"를 한 자리에서 보여 주는 것이 데모의 요점이라, 그 사이에 로그인 화면을
끼우면 시연이 끊기기 때문입니다.

운영자 페르소나만 다르게 다룹니다. 운영자 세션은 은닉 거래를 평문으로
열고(`/admin/audit`), 임의 주소에서 강제 회수하고(`/admin/force-recover`), mKRW를
발행합니다. 그래서 `POST /auth/login {personaId:"admin"}`은 `is_admin` 표시가 있는
계정에만 세션을 내주고, 표시가 없으면 403입니다. 터널을 외부에 열 때는 시연자 본인
계정에만 `pnpm users grant`로 권한을 주십시오.

운영자 콘솔의 감사 로그 탭도 운영자 세션이면 열립니다. 누가 언제 무엇을 열었는지는
`audit_reads`와 온체인에 남습니다. 사용자·가맹점 세션으로는 403입니다.

### 단건 조회

`/payments/:id`처럼 id로 하나를 읽는 경로는 당사자에게만 열립니다. 결제는 낸 쪽과
받은 쪽 둘 다, 충전·환불은 본인, 운영자는 전부입니다. 남의 것을 조회하면 아예
존재하지 않을 때와 같은 404가 돌아오므로, 응답만으로 존재 여부를 알아낼 수 없습니다.

데모 게이트 토큰과 페르소나 세션 토큰은 같은 `JWT_SECRET`으로 서명하되 `kind`
클레임이 다릅니다. 게이트 토큰을 `Authorization` 헤더에 넣어 운영자 세션처럼 쓰는
교차 사용은 거부됩니다.

## 시연 (휴대폰 · PWA)

```bash
pnpm demo:build            # apps/web 빌드
pnpm demo:serve            # 정적 + /api 프록시를 한 오리진(:8080)에서 서빙
pnpm demo:tunnel           # cloudflared tunnel --url http://localhost:8080
```

카메라 QR 스캔에는 HTTPS가 필요합니다(`getUserMedia`는 보안 컨텍스트 전용).
터널로 받은 HTTPS 주소를 휴대폰에서 열고 홈 화면에 추가하면 주소창 없이
전체화면으로 실행됩니다. 사용자용·가맹점용 휴대폰 2대에 같은 주소를 띄우고 역할만
다르게 고르면 결제 장면을 그대로 재현할 수 있습니다.

- 토큰을 역할별로 나눠 저장하므로 한 브라우저에서 세 역할에 동시에 로그인할 수 있습니다.
- QR 입력은 카메라와 사진 두 가지입니다. 데스크톱만으로 시연할 때는 화면 캡처를
  붙여넣는 '사진'을 씁니다.
- 아이콘 재생성은 `pnpm icons`입니다.

### 역할별 오리진 분리

한 URL에서 역할을 바꿔 가며 보여 주는 대신, 역할마다 오리진을 따로 열 수 있습니다.

| 오리진  | 화면        | 바인딩                              |
| ------- | ----------- | ----------------------------------- |
| `:8081` | 사용자 앱   | `0.0.0.0` (LAN·터널 공개)           |
| `:8082` | 가맹점 앱   | `0.0.0.0` (LAN·터널 공개)           |
| `:8083` | 운영자 콘솔 | `127.0.0.1`, 기본적으로 외부 비공개 |

빌드는 하나를 공유합니다. 각 서버가 `/config.js`로 `window.__CHAK__.role`을 주입해
앱을 그 역할에 고정하므로, 역할별로 다시 빌드할 필요가 없습니다.

고정된 오리진에서는 역할 선택 화면을 거치지 않고 해당 앱이 바로 열리고, 다른 역할
경로로 들어가도 자기 역할로 302 리다이렉트됩니다. 매니페스트도 역할별로 달라서 홈
화면에 각각 다른 이름과 아이콘으로 잡힙니다.

```bash
pnpm demo:serve:split
cloudflared tunnel --url http://localhost:8081   # 사용자용 휴대폰에 줄 주소
cloudflared tunnel --url http://localhost:8082   # 가맹점용 휴대폰에 줄 주소

ADMIN_HOST=0.0.0.0 pnpm demo:serve:split         # 콘솔까지 외부에 열 때만
PORT_USER=9001 PORT_MERCHANT=9002 pnpm demo:serve:split
```

오리진을 나눠도 권한이 나뉘지는 않습니다. 화면을 감출 뿐이고, 실제 권한은 데모
게이트와 `is_admin` 두 겹이 전부입니다.

## 로컬 체인으로 전 플로우 돌리기

데브넷 없이 컨트랙트 배포부터 결제·정산·취소까지 한 컴퓨터 안에서 돌립니다.
데브넷이 죽었거나, 상태를 마음껏 망가뜨려 보고 싶거나, 오프라인일 때 씁니다.

```bash
pnpm db:up            # Postgres (한 번만)
pnpm local:up         # anvil 기동 + 컨트랙트 배포 + 온체인/DB 시딩 + .env.local 작성

ENV_FILE=.env.local pnpm dev

pnpm local:e2e
pnpm local:verify-policy    # 11건
pnpm local:down             # anvil 종료
```

`local:up`은 체인과 DB를 항상 함께 초기화합니다. 은닉 기장이 체인 상태와 1:1로
대응하므로(I3) 한쪽만 리셋하면 곧바로 불일치가 생깁니다. 로컬 DB는 `chak_local`로
분리되어 데브넷 데모 데이터(`chak`)를 건드리지 않고, 설정도 `.env.local`에만 쓰므로
`.env`는 그대로 남습니다.

`.env`의 니모닉이 anvil 기본 니모닉과 같고 D1 모델에서 트랜잭션을 제출하는 주소가
idx 0–5(배포자·운영자·릴레이어·풀·감사자)뿐이라, anvil이 기본으로 채워 주는 계정으로
충분합니다. 데브넷과 다른 점은 시퀀서 허용 목록이 없다는 것 하나입니다(anvil은 누구나
제출 가능). 그 정책은 spec §2.2 Q0에서 실측으로 확인했고, 나머지 온체인 정책은 전부
컨트랙트 훅에 있으므로 `local:verify-policy`가 11건으로 매번 검사합니다.

## Privacy Boost

기본값은 빠른 로컬 개발용 Mock 어댑터입니다.

- `shield` / `unshield`는 실제 온체인 LCT 이동이며, 그대로 공개됩니다.
- `send`(결제, 정산 전 취소)는 DB 기장만 남고 온체인에는 아무것도 남지 않습니다.

따라서 결제는 블록 익스플로러에서 조회되지 않고 감사 뷰에서만 평문으로 보입니다.
Mock 감사 조회도 감사자 EOA가 결과 digest를 온체인에 기록한 뒤에만 반환하고, 은닉
전송 직전에 KYC·가맹점 활성·동결·pause 정책을 다시 확인하므로 DB 기장이 ERC-20
전송 훅을 우회하지 않습니다.

`PRIVACY_ADAPTER=pb`는 `@sunnyside-io/privacy-boost`를 씁니다. 계정 키는 커스터디
지갑 서명으로 파생하고 복구 니모닉은 AES-256-GCM으로 DB에 저장합니다. Shield는
사용자 EIP-2612 승인 → 허용 목록의 PB relayer가 LCT 인수 → 같은 relayer가 PB deposit
calldata 제출 순으로 진행되므로, 사용자 EOA가 직접 트랜잭션을 보낼 일이 없습니다.
Send/unshield는 PB request ID와 결과를 `pb_operations`에 먼저 기록하고, 응답이
유실되면 인덱서 이력과 대조해 중복 제출을 막습니다. 감사 조회는 등록된 감사자 EOA의
EIP-712 서명과 PB AuditGateway를 씁니다.

`/api/v1/audit/*`는 세 겹으로 막혀 있습니다. `X-Admin-Key`(서버 운영자 키), 감사자
EIP-712 서명, 그리고 AuditGateway의 온체인 `isAuditor` 확인입니다. 키는 백엔드에서만
쓰고(`PB_ADMIN_KEY`, secret manager 주입) 프런트로 나가지 않습니다.

API 요청·상태 전이·컨트랙트 RPC/트랜잭션·PB 호출은 `GET /admin/activity-feed`(SSE,
운영자 인증 필요)로 줄 단위로 흘려볼 수 있습니다. 서버는 키·인증 헤더·복구 구문·raw
calldata·서명된 트랜잭션·PB 자격증명을 내보내기 전에 지우고, `adminkey`가 들어간 키
이름은 `[REDACTED]`로 가립니다 (`apps/api/src/realtime/activity.ts`).

### 설정

PB 풀에 LCT를 토큰으로 등록하고 `AUDITOR_ADDR`도 AuditGateway에 등록해야 합니다.
LCT는 `privacyPool`과 `privacyRelayer`가 정확히 배선된 상태로 배포되어야 합니다.
I3가 pool 보유량과 은닉 잔액 합이 같다는 조건이므로, PB 앱의
shield/transfer/unshield fee는 0으로 둡니다. 어댑터는 shield/unshield를 마친 뒤
이 등호가 인덱서에 반영될 때까지 기다립니다.

```bash
PRIVACY_ADAPTER=pb
PB_SERVER_URL=http://127.0.0.1:8080
PB_APP_ID=app_...
PB_ADMIN_KEY=...                 # 감사 API용, 백엔드 전용
PB_AUDIT_GATEWAY=0x...           # 지정 시 부팅 때 감사자 등록까지 검증
PRIVACY_POOL_ADDR=0x...          # PB가 보고하는 실제 pool
PB_RELAYER_PK=0x...              # shield calldata 제출자
PB_ALLOW_PLAINTEXT=false         # 암호화 transport를 기본으로 강제
PB_TIMEOUT_MS=180000

# 선택: PB API-secret의 full-session token exchange
PB_CLIENT_ID=...
PB_CLIENT_SECRET=...
```

`PB_CLIENT_ID`와 `PB_CLIENT_SECRET`은 반드시 함께 설정해야 하며 브라우저로는
전달되지 않습니다. rc.6 SDK는 Phase-A wallet bootstrap에 별도 app credential을 넣을 수
없어 PB 앱에서 `app_id_only`도 켜 두어야 하고, 이후 full-session token은 API secret을
포함해 PB의 WASM 암호화 transport로 교환됩니다. SDK가 bootstrap 단계에서 credential을
받아 주면 `app_id_only` 요구를 없앨 수 있습니다.

서버는 부팅할 때 chain ID, server/pool 주소, LCT `privacyPool`, LCT `privacyRelayer`,
그리고 `PB_AUDIT_GATEWAY`를 준 경우 감사자 등록까지 교차 검증합니다. 하나라도 다르면
Mock으로 물러서지 않고 그대로 실패합니다. 현재 어댑터와 검증된 주소는 `/health`의
`privacy` 필드에서 볼 수 있습니다.

### 로컬 PB 스택으로 시연하기

`pnpm pb:local:*`은 Privacy Boost 백엔드가 `../privacy-boost-backend`에 체크아웃되어
있어야 동작합니다(위치는 `PB_BACKEND_ROOT`로 바꿉니다). PB 백엔드는 이 저장소에
포함되지 않으므로 따로 받아야 합니다. 없더라도 `PRIVACY_ADAPTER=mock`으로 나머지 전
기능은 그대로 시연할 수 있습니다. 도메인 코드와 화면은 어느 어댑터인지 알지
못합니다(`packages/privacy/src/port.ts`).

이미 배포된 PB 데브넷에 붙일 수도 있습니다. 이때는 PB 백엔드를 로컬에 두지 않아도
`.env.devnet-pb`의 `PB_SERVER_URL`만 있으면 됩니다
([`docs/devnet-pb-deployment.md`](docs/devnet-pb-deployment.md)).

```bash
pnpm pb:local:setup        # 최초 1회 또는 PB/Chak 설정을 다시 검증할 때
pnpm pb:local:dev          # 실제 PB API(:3001) + 프런트(:5180)
pnpm pb:local:status       # 다른 터미널에서 mock fallback이 꺼졌는지 확인
```

`pb:local:status`는 다음을 모두 확인하지 못하면 실패합니다.

- PB public/admin readiness와 RPC chain ID
- LCT의 실제 PB pool·relayer 배선
- PB TokenRegistry의 LCT 등록
- PB AuditGateway의 감사자 등록
- Chak API가 `privacyAdapter=pb`, `privacy.ready=true`로 응답하는지

완전히 깨끗한 임시 체인과 PB 개발 DB로 다시 만들려면 `pnpm pb:local:fresh` 뒤에
`pnpm pb:local:dev`를 실행합니다. 이 명령은 `../privacy-boost-backend`의 로컬 개발
체인/DB 상태를 교체하므로 기존 로컬 private note는 사라집니다. 인프라까지 내릴 때는
`pnpm pb:local:down`입니다.

이 프로파일에서 shield/send/unshield/balance/audit은 fixture 응답이나
`MockPrivacyPort`가 아니라 실제 PB SDK와 로컬 PB 프로토콜을 통과합니다. 다만 사업
쪽 데이터는 의도적으로 지어낸 것입니다. `KRWMock`은 실제 은행 원화 대신 쓰는 테스트
토큰이고, 시드 사용자·가맹점·KYC·초기 잔액도 데모용입니다. 거래 실행과 프라이버시
경로는 실제이고, 외부 은행·실명확인 연동은 시뮬레이션입니다.

## 배포

```text
  브라우저 ──HTTPS──> Vercel (정적 프런트)
       │
       └────HTTPS────> App Runner (Chak API, 1대 고정)
                            ├── RDS Postgres 16 (퍼블릭 + TLS 검증)
                            ├── toss-0 데브넷 RPC
                            └── Privacy Boost 스테이징
```

프런트가 HTTPS이므로 API도 HTTPS여야 합니다. 그렇지 않으면 브라우저가 모든 요청을
혼합 콘텐츠로 막습니다. App Runner는 도메인·인증서·ALB 없이
`https://<id>.<region>.awsapprunner.com`을 바로 내주기 때문에, 이 조건을 맞추는 데
손이 가장 적게 갑니다.

인스턴스는 1대로 고정합니다. SSE 구독자 목록·실시간 로그 버퍼·로그인 시도 제한이
프로세스 메모리에 있어서, 2대가 되면 접속한 인스턴스에 따라 피드가 갈라집니다.
(릴레이어 논스는 Postgres advisory lock으로 이미 직렬화됩니다.)

### API → AWS

```bash
aws configure sso                        # 또는 aws configure
node scripts/deploy-aws.mjs --only=network,db,secrets,iam,image
```

RDS·SSM·IAM·ECR을 만들고 이미지를 올립니다(5~10분). 모든 단계가 멱등이므로 중간에
실패해도 같은 명령을 다시 실행하면 됩니다.

```bash
node scripts/deploy-db.mjs               # 로컬 chak_devnet2 → RDS 복제
node scripts/deploy-aws.mjs --web-origin=https://<프로젝트>.vercel.app
```

`deploy-db.mjs`가 새로 시딩하지 않고 복제하는 이유는 PB 계정의 복구 시크릿이
`pb_accounts`에 있기 때문입니다. 빈 DB에 시딩하면 같은 주소로 새 PB 계정이 생기고,
풀에 이미 들어간 은닉 잔액이 옛 계정에 묶여 I3가 깨집니다. 온체인이 완전히 새것일
때만 `--fresh`를 씁니다.

| 명령                                              | 용도                  |
| ------------------------------------------------- | --------------------- |
| `node scripts/deploy-aws.mjs --only=image,app`    | 코드만 다시 배포      |
| `node scripts/deploy-aws.mjs --web-origin=…`      | CORS 허용 오리진 변경 |
| `node scripts/deploy-aws.mjs --status`            | 서비스·DB 상태        |
| `node scripts/deploy-aws.mjs --destroy --confirm` | RDS·App Runner 삭제   |

민감한 값(개인키·니모닉·`KEYSTORE_MASTER_KEY`·`JWT_SECRET`·DB URL)은
SSM SecureString(`/chak/prod/*`)에 넣어 두고 컨테이너가 실행할 때 읽어 갑니다. 이미지에는
`.env`가 들어가지 않습니다(`.dockerignore`).

### 프런트 → Vercel

루트의 `vercel.json`은 pnpm 워크스페이스에서 `@chak/web`만 빌드하고 `apps/web/dist`를
공개합니다. Vercel 프로젝트의 Root Directory는 저장소 루트(`.`)로 두고, Production·
Preview·Development 환경에 API 주소를 넣습니다.

```text
VITE_API_URL=https://<id>.<region>.awsapprunner.com
```

값 끝에 `/api`를 붙이지 마십시오. 클라이언트가 `VITE_API_URL` 뒤에 `/health`,
`/auth/login`을 그대로 이어 씁니다. API 쪽에는 쉼표로 구분한 정확한 웹 오리진을
설정합니다.

```text
CORS_ORIGINS=https://app.example.com,https://staging.example.com
```

`NODE_ENV=production`인 API는 `CORS_ORIGINS`가 없으면 시작하지 않습니다. 배포 후 나온
Vercel 주소로 `--web-origin`을 한 번 더 실행해 CORS를 맞춥니다. API는 SSE와 오래 걸리는
요청을 쓰므로, Vercel rewrite로 우회시키지 않고 클라이언트가 HTTPS API 도메인을 직접
호출하게 둡니다.

### 알아 둘 것

- RDS가 퍼블릭입니다. App Runner는 송신 IP가 고정되지 않아 보안 그룹으로 좁힐 수
  없습니다(VPC 커넥터를 붙이면 가능하지만, 그 순간 RPC·PB로 나가는 트래픽에 NAT
  게이트웨이가 필요해집니다). 대신 32바이트 난수 비밀번호와 `rds.force_ssl=1`,
  클라이언트 쪽 `sslmode=verify-full`로 막았습니다. 운영으로 갈 때 가장 먼저 바꿀
  지점입니다.
- 비용은 유휴 시 RDS db.t4g.micro(~$13/월) + App Runner 메모리 2GB(~$10/월)입니다.
  App Runner는 요청을 처리하는 동안만 vCPU를 과금하는데, SSE 연결이 열려 있으면 그동안
  계속 활성으로 봅니다. 운영자 콘솔을 하루 종일 띄워 두면 vCPU 요금이 붙으므로, 시연이
  없을 때는 `--destroy`로 내리거나 콘솔 탭을 닫아 두십시오.
- 헬스체크는 TCP입니다. `/health`로 잡으면 RPC나 PB가 잠깐 흔들릴 때 컨테이너가
  재시작됩니다.

### 컨트랙트 재배포

컨트랙트는 데브넷에 이미 배포되어 있고 주소도 `.env`에 채워져 있습니다. 다시
배포해야 한다면 아래 순서를 따릅니다.

```bash
set -a && . .env && set +a
cd contracts
forge script script/Deploy.s.sol:Deploy --rpc-url $RPC_URL --broadcast --slow
# 출력된 주소를 .env에 반영한 뒤
forge script script/Seed.s.sol:Seed --rpc-url $RPC_URL --broadcast --slow
```

## 검증

```bash
pnpm typecheck
pnpm test                        # Vitest: 멱등 privacy ledger + crash failpoints
pnpm contracts:test              # 86개 (단위·정책·1000×50 invariant 캠페인)
pnpm e2e                         # 충전·결제·정산·출금·취소 4분기·경합
pnpm contracts:verify-policy     # 배포된 컨트랙트에 정책 차단 시나리오 11건 실행
pnpm test:e2e                    # Playwright (Chromium desktop/mobile)
cd contracts && forge fmt --check
```

`verify-policy`는 브로드캐스트 없이 포크 위에서 시뮬레이션하므로 체인 상태를 바꾸지
않습니다. 단위 테스트가 갓 배포한 로컬 컨트랙트를 보는 것과 달리, 이 스크립트는 실제
시연에 쓰는 컨트랙트·명부·롤 상태를 그대로 검사합니다. 실패 시 exit code 1이라 CI에
그대로 물릴 수 있습니다.

상태머신 recovery drill은 `CHAOS_FAILPOINT=<point>`로 외부 효과 직후 프로세스를
SIGKILL할 수 있습니다. 지원하는 지점 목록은 `apps/api/src/lib/chaos.ts`의
`CHAOS_POINTS` 하나만 보면 됩니다.

## 문서

무엇이 기준 문서이고 무엇이 참고인지는 [`docs/README.md`](docs/README.md)에 있습니다.
