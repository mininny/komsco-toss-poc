# 지역사랑상품권 QR Pay 토큰화 PoC

기획서의 PoC를 Mock과 실제 Privacy Boost 두 프로파일로 구현한 결과물입니다.
기본 개발 프로파일은 Mock이며, `PRIVACY_ADAPTER=pb`에서는 PB SDK·인덱서·릴레이·
AuditGateway를 실제로 사용합니다. 설계 근거와 상세 명세는
[`docs/implementation-spec.md`](docs/implementation-spec.md)를 참고하세요.

## 실행 (개발)

```bash
pnpm install
pnpm local:up              # anvil + 컨트랙트 배포 + .env.local 생성
pnpm db:up                 # Postgres 16 (:5433)
pnpm demo:seed             # DB 페르소나·지갑 등록
pnpm dev                   # API(:3001) + 통합 앱(:5180) 동시 실행
```

> **설정이 먼저입니다.** API는 컨트랙트 주소·키·DB 주소를 환경변수로 받고, 하나라도
> 없으면 `missing env: RPC_URL`처럼 즉시 멈춥니다. `pnpm local:up`이 로컬 체인용
> `.env.local`을 만들어 주므로 위 순서대로면 손댈 것이 없습니다. 데브넷이나 배포
> 환경을 직접 구성한다면 [`.env.example`](.env.example)을 복사해 채우십시오 —
> 필요한 값 전체와 각각이 무엇인지가 그 파일에 있습니다.

`http://localhost:5180` 하나만 열면 됩니다.

| 경로        | 화면        |
| ----------- | ----------- |
| `/`         | 역할 선택   |
| `/user`     | 사용자 앱   |
| `/merchant` | 가맹점 앱   |
| `/admin`    | 운영자 콘솔 |

프론트는 항상 같은 오리진의 `/api`를 호출하고 개발 서버가 백엔드로 프록시합니다.
따라서 **휴대폰에서 열어도 기기별 설정이 필요 없습니다**.

## 접근 통제

문은 하나입니다 — 데모 게이트. 그 안쪽은 페르소나 역할로만 나뉩니다.

### 데모 게이트 — 발급된 계정만

첫 방문자는 역할 선택 화면도 보지 못하고 로그인 화면을 만납니다. **가입 화면은
없습니다** — 계정은 운영자가 CLI로 미리 만든 것만 존재하므로, 주소를 아는 것만
으로는 들어올 수 없습니다.

```bash
pnpm users add 홍길동            # 비밀번호를 만들어 한 번만 출력한다
pnpm users list
pnpm users remove 홍길동          # 즉시 접속 차단

pnpm users grant 홍길동           # 운영자 콘솔을 열 수 있게 한다
pnpm users revoke 홍길동          # 운영자 권한만 회수 (계정은 남는다)
```

배포된 RDS를 대상으로 할 때는 DB 주소만 바꿔 끼웁니다.

```bash
DATABASE_URL="$(node scripts/deploy-aws.mjs --profile sandbox \
  --region ap-northeast-1 --print-db-url)" \
  ENV_FILE=.env.devnet-pb pnpm users add 홍길동
```

판정은 서버가 합니다. `/health`와 로그인을 뺀 **모든 API가 `x-chak-gate` 토큰을
요구**하므로, 프런트를 우회해 `curl`로 두드려도 401입니다. 가입 경로는 서버에도
없으므로 404입니다.

```bash
curl localhost:3001/personas
# {"error":{"code":"AUTH_REQUIRED", ...}}   HTTP 401
```

| 항목      | 값                                                   |
| --------- | ---------------------------------------------------- |
| 계정 저장 | `app_users` 테이블 · 비밀번호는 scrypt 해시(N=16384) |
| 계정 발급 | `pnpm users add` (apps/api/src/scripts/users.ts)만   |
| 토큰      | JWT 7일 · `x-chak-gate` 헤더                         |
| 시도 제한 | 같은 IP·아이디 조합으로 15분 10회 실패 시 429        |
| 운영자    | `app_users.is_admin` — `pnpm users grant`로만 붙는다 |

비밀번호는 해시로만 저장되므로 발급 시 출력된 값을 놓치면 다시 볼 수 없습니다.
잃어버리면 `remove` 후 `add`로 재발급합니다.

### 운영자 페르소나 — 게이트 안에서 한 겹 더

사용자·가맹점 페르소나에는 비밀번호가 없습니다. 데모의 요점이 "김민수로 사서
동네슈퍼로 받는다"를 한 자리에서 보여 주는 것이라, 그 사이에 로그인 화면을 끼우면
시연이 끊기기 때문입니다.

**운영자만 예외입니다.** 운영자 세션은 남의 은닉 거래를 평문으로 열고(`/admin/audit`),
임의 주소에서 강제 회수하고(`/admin/force-recover`), mKRW를 발행합니다. 게이트를
지난 사람이면 누구나 `POST /auth/login {personaId:"admin"}` 한 번으로 그것을 받는
상태였으므로, 이제 `is_admin` 표시가 있는 계정에만 내줍니다. 표시가 없으면 403입니다.

```bash
pnpm users grant 홍길동     # 시연자 본인 계정에만
```

### 감사 로그

운영자 콘솔의 **감사 로그** 탭은 운영자 세션이면 열립니다. 한때 감사자 계정으로
한 겹 더 잠갔지만, 운영자 세션 자체가 위처럼 제한되므로 두 번째 비밀번호는
시연 중 마찰만 남겼습니다.

열람 증적은 그대로입니다 — 누가 언제 무엇을 열었는지 `audit_reads`와 온체인에
남고, 콘솔의 **열람 증적** 칸에서 바로 보입니다. 사용자·가맹점 세션으로는 여전히
403입니다.

### 단건 조회

`/payments/:id`처럼 id로 하나를 읽는 경로는 **당사자에게만** 열립니다. 결제는 낸
쪽과 받은 쪽 둘 다, 충전·환불은 본인, 운영자는 전부입니다. 남의 것을 부르면 없는
것과 같은 404를 돌려주어, 응답만으로 존재 여부를 훑을 수 없게 합니다.

> 두 토큰(데모 게이트·페르소나 세션)은 같은 `JWT_SECRET`으로 서명하되 `kind`
> 클레임이 다릅니다. 게이트 토큰을 `Authorization` 헤더에 넣어 운영자인 척하는
> 식의 교차 사용은 거부됩니다.

## 실제 Privacy Boost 로컬 시연

`pnpm dev`의 기본 프로파일은 빠른 UI 개발용 Mock입니다. 실제 PB 서버·인덱서·
프루프 워커·풀·AuditGateway와 이 앱의 Postgres를 함께 쓰려면 다음 전용 명령을
사용합니다.

> **이 절은 별도 저장소를 요구합니다.** `pnpm pb:local:*` 명령은 Privacy Boost
> 백엔드가 `../privacy-boost-backend`에 체크아웃되어 있어야 동작합니다(위치는
> `PB_BACKEND_ROOT`로 바꿀 수 있습니다). 그 저장소는 이 인도물에 포함되지 않으며,
> 별도로 제공받아야 합니다. 없다면 `PRIVACY_ADAPTER=mock`으로 나머지 전 기능을
> 그대로 시연할 수 있습니다 — 도메인 코드와 화면은 어느 어댑터인지 알지 못합니다
> (`packages/privacy/src/port.ts`).
>
> 이미 배포된 PB 데브넷에 붙는 경로도 있습니다. 이때는 사이드카 저장소 없이
> `.env.devnet-pb`의 `PB_SERVER_URL`만 있으면 됩니다 —
> [`docs/devnet-pb-deployment.md`](docs/devnet-pb-deployment.md) 참고.

```bash
# 최초 1회 또는 PB/Chak 설정을 다시 검증할 때
pnpm install
pnpm pb:local:setup

# 매일 실행할 때: 실제 PB API(:3001) + 프론트(:5180)
pnpm pb:local:dev

# 다른 터미널에서 mock fallback이 꺼졌는지 증명
pnpm pb:local:status
```

브라우저에서 `http://localhost:5180`을 엽니다. 랜딩 하단에
`Privacy Boost · REAL`과 `PB ready`가 둘 다 표시되어야 합니다.
운영자 콘솔의 **감사 로그** 탭에서는 결제 한 건이 실제 PB 참조와 온체인 트랜잭션을
달고 들어오는 것을 확인할 수 있습니다.

API 요청·상태 전이·컨트랙트 RPC/트랜잭션·Privacy Boost shield/send/unshield/audit을
줄 단위로 흘리던 화면은 콘솔에서 내렸습니다. 스트림 자체는 서버에 그대로 있으므로
필요하면 `GET /admin/activity-feed`(SSE, 운영자 인증 필요)를 직접 구독합니다. 키·인증
헤더·복구 구문·raw calldata·서명된 트랜잭션·PB 자격증명은 서버에서 제거합니다.
`pb:local:status`는 다음을 모두 확인하지 못하면 실패합니다.

- PB public/admin readiness와 RPC chain ID
- LCT의 실제 PB pool·relayer 배선
- PB TokenRegistry의 LCT 등록
- PB AuditGateway의 감사자 등록
- Chak API가 `privacyAdapter=pb`, `privacy.ready=true`로 응답하는지

완전히 깨끗한 임시 체인과 PB 개발 DB로 다시 만들려면 아래 명령을 사용합니다.
이 명령은 `../privacy-boost-backend`의 **로컬 개발 체인/DB 상태를 교체**하므로 기존
로컬 private note는 사라집니다.

```bash
pnpm pb:local:fresh
pnpm pb:local:dev
```

종료는 앱 터미널에서 `Ctrl-C`를 누른 뒤 인프라까지 내릴 때만 실행합니다.

```bash
pnpm pb:local:down
```

이 프로파일에서 shield/private send/unshield/balance/audit는 fixture 응답이나
`MockPrivacyPort`가 아니라 실제 PB SDK와 로컬 PB 프로토콜을 통과합니다. 다만 PoC의
사업 입력은 의도적으로 합성입니다. `KRWMock`은 실제 은행 원화 대신 쓰는 테스트
토큰이고, 시드 사용자·가맹점·KYC·초기 잔액도 데모 데이터입니다. 즉 **거래 실행과
프라이버시 경로는 실제이고, 외부 은행·실명확인 연동은 시뮬레이션**입니다.

## 시연 (휴대폰 · PWA)

```bash
pnpm demo:build            # apps/web 빌드
pnpm demo:serve            # 정적 + /api 프록시를 한 오리진(:8080)에서 서빙

# 카메라 QR 스캔에는 HTTPS가 필요합니다 (getUserMedia는 보안 컨텍스트 전용)
pnpm demo:tunnel           # cloudflared tunnel --url http://localhost:8080
```

### 역할별 오리진 분리 — `pnpm demo:serve:split`

한 URL에서 역할을 바꿔 가며 보여 주는 대신, **역할마다 오리진을 따로** 열 수 있습니다.

| 오리진  | 화면        | 바인딩                                              |
| ------- | ----------- | --------------------------------------------------- |
| `:8081` | 사용자 앱   | `0.0.0.0` (LAN·터널 공개)                           |
| `:8082` | 가맹점 앱   | `0.0.0.0` (LAN·터널 공개)                           |
| `:8083` | 운영자 콘솔 | `127.0.0.1` — **기본적으로 외부에 열리지 않습니다** |

빌드는 하나를 공유합니다. 각 서버가 `/config.js`로 `window.__CHAK__.role`을 주입해
앱을 그 역할에 고정하므로, 역할별로 다시 빌드할 필요가 없습니다.

고정된 오리진에서는

- `/`와 다른 역할 경로는 자기 역할로 302 리다이렉트됩니다 (사용자 URL에서 `/admin`을 눌러도 사용자 앱)
- 랜딩의 역할 선택 화면을 거치지 않고 해당 앱이 바로 열립니다
- 매니페스트가 역할별로 바뀌어, 홈 화면에 추가하면 기기마다 다른 이름·아이콘으로 잡힙니다

```bash
pnpm demo:serve:split
cloudflared tunnel --url http://localhost:8081   # 사용자용 휴대폰에 줄 주소
cloudflared tunnel --url http://localhost:8082   # 가맹점용 휴대폰에 줄 주소

ADMIN_HOST=0.0.0.0 pnpm demo:serve:split         # 콘솔까지 외부에 열 때만
PORT_USER=9001 PORT_MERCHANT=9002 pnpm demo:serve:split
```

> **오리진 분리는 화면을 감출 뿐 권한을 나누지 않습니다.** 권한은 두 겹으로
> 나뉩니다 — 데모 게이트(계정 로그인)가 API 전체를 덮고, 그 안에서 운영자
> 페르소나는 `is_admin` 표시가 있는 계정에만 열립니다. 터널을 외부에 열 때는
> 운영자 권한을 시연자 본인 계정에만 주십시오(`pnpm users grant <아이디>`).

터널이 준 HTTPS 주소를 휴대폰에서 열고 **홈 화면에 추가**하면 주소창 없이
전체화면으로 실행됩니다. 사용자용·가맹점용 휴대폰 2대에 같은 주소를 띄우고
역할만 다르게 고르면 실제 결제 장면을 그대로 재현할 수 있습니다.

- 토큰은 역할별로 분리 저장되므로 한 브라우저에서 세 역할 동시 로그인이 됩니다.
- QR 스캔은 **카메라 / 사진 선택 / 페이로드 직접 입력** 3가지를 지원합니다.
  데스크톱만으로 시연할 때는 '사진'(화면 캡처 붙여넣기)이나 '직접 입력'을 씁니다.
- 아이콘 재생성: `pnpm icons`

### 화면 — 실제 chak 앱을 그대로 옮김

사용자·가맹점 앱은 실제 chak 앱의 화면 구조를 그대로 구현했습니다.
셸 컴포넌트는 `packages/ui/src/appchrome.tsx`, 디자인 시스템은
`packages/ui/src/styles.css` 한 곳에 있습니다.

> 참고한 실제 앱 화면 캡처(`ref-images/`)는 권리 관계가 이 저장소와 달라
> 추적하지 않습니다. 작업자 로컬에만 두십시오.

| 층          | 토큰                                | 범위                                                 |
| ----------- | ----------------------------------- | ---------------------------------------------------- |
| 페이지 크롬 | `--canvas` `--ink` `--accent` …     | 역할 선택 랜딩 화면. 시스템 테마(라이트/다크)를 따름 |
| 제품 표면   | `--p-bg` `--p-text` `--p-primary` … | 앱 안쪽. 실제 앱대로 **항상 라이트**                 |

제품 라우트에서는 시연용 상단바·역할 전환 탭·기기 목업을 렌더하지 않고,
**기기별 콘텐츠 크기만 제한**합니다.

| 뷰포트                  | 레이아웃                                                         |
| ----------------------- | ---------------------------------------------------------------- |
| ≥ 900px (데스크톱)      | 사용자·가맹점은 최대 `390×780`, 운영자 콘솔은 최대 `1200px` 너비 |
| < 900px (휴대폰·태블릿) | 가용 화면을 다 쓰고 세이프에어리어 적용                          |

두 앱 모두 **하단 탭바 5칸**(가운데가 솟은 QR 버튼)으로 움직이고, 홈은
`잔액 → 상품권 카드 → 흰 시트의 8칸 퀵메뉴` 순서입니다. 결제·충전처럼 한 번에
하나씩 끝내는 흐름만 탭바를 감추고 화면 스택으로 진행합니다.

|           | 사용자                                                     | 가맹점                                         |
| --------- | ---------------------------------------------------------- | ---------------------------------------------- |
| 탭        | 홈 · 충전하기 · QR 결제 · 이용내역 · 전체메뉴              | 홈 · 환불승인 · 결제받기 · 매출내역 · 전체메뉴 |
| 하위 화면 | 내 지갑 상세 · 계좌관리 · 마이페이지 · 이용안내 · 환불받기 | 스왑·출금 · 정산계좌 · 가맹점 정보             |

**구현하지 않은 기능은 생김새를 그대로 두고 반응만 하지 않습니다.** 실제 앱에는
있지만 이 PoC의 범위 밖인 항목(선물하기·가맹점 찾기·현금영수증·수당·제휴몰·
기부하기 …)은 화면에서 지우지도, 흐리게 칠하지도, '준비 중' 같은 표시를 붙이지도
않습니다 — 실제 앱을 그대로 옮긴 화면이 목적이지 구현 범위를 화면에 적는 것이
목적이 아니기 때문입니다. `appchrome.tsx`의 버튼들은 `onClick`이 없으면 스스로
`disabled`가 되므로, 화면 코드에서 핸들러를 붙이지 않는 것만으로 그 상태가 됩니다.

값이 정해져 생기는 **진짜 비활성 상태**는 그대로 흐려집니다 — 금액을 넣기 전의
`다음` 버튼, 이번 달 너머로 못 가는 월 이동 화살표가 그렇습니다.

### 화면의 말 — 구현 용어는 앱 밖에

사용자·가맹점 앱에는 **구현 용어를 쓰지 않습니다.** 지갑 주소·익스플로러 링크·
컨트랙트·소각·담보·프라이버시 풀·은닉·스테이블코인·온체인·서명·트랜잭션·취소 분기
코드(S1~S4)는 화면에 등장하지 않습니다. 쓰는 사람이 판단에 쓸 수 없는 말이기
때문입니다.

| 안에서                      | 화면에서                        |
| --------------------------- | ------------------------------- |
| 지자체 수탁 지갑 (LCT 잔액) | 지역사랑상품권 · 사용 가능 금액 |
| 개인지갑 (mKRW 잔액)        | 연결 계좌 · 잔액                |
| 가맹점 정산 지갑 / 개인지갑 | 정산 계좌 / 출금 계좌           |
| redeem(스왑) / withdraw     | 원화로 정산 / 계좌로 출금       |
| 동적 QR / 정적 QR           | 결제 QR / 매장 QR               |
| 풀 내부 은닉 전송           | 나와 가맹점만 볼 수 있습니다    |

같은 사실을 정확한 기술 용어로 봐야 하는 사람은 **운영자 콘솔**을 씁니다 —
담보 게이지·감사 로그·프라이버시 풀 잔액 대사는 모두 거기에 있고, 이 문서의
나머지 부분도 그 용어를 그대로 씁니다.

### 배포 — API는 AWS, 프런트는 Vercel

```text
  브라우저 ──HTTPS──> Vercel (정적 프런트)
       │
       └────HTTPS────> App Runner (Chak API, 1대 고정)
                            ├── RDS Postgres 16 (퍼블릭 + TLS 검증)
                            ├── toss-0 데브넷 RPC
                            └── Privacy Boost 스테이징
```

프런트가 HTTPS이므로 **API도 HTTPS여야 합니다** — 아니면 브라우저가 모든 요청을
혼합 콘텐츠로 막습니다. App Runner를 고른 이유가 이것입니다: 도메인·인증서·ALB
없이 `https://<id>.<region>.awsapprunner.com`을 그냥 줍니다.

**인스턴스는 1대로 고정합니다.** SSE 구독자 목록·실시간 로그 버퍼·로그인 시도
제한이 프로세스 메모리에 있어서, 2대가 되면 접속한 인스턴스에 따라 피드가
갈라집니다. (릴레이어 논스만은 Postgres advisory lock으로 이미 직렬화됩니다.)

#### 1. API → AWS

```bash
aws configure sso                        # 또는 aws configure
node scripts/deploy-aws.mjs --only=network,db,secrets,iam,image
```

RDS·SSM·IAM·ECR을 만들고 이미지를 올립니다(5~10분). 모든 단계가 멱등이라
중간에 실패하면 같은 명령을 다시 실행하면 됩니다.

```bash
node scripts/deploy-db.mjs               # 로컬 chak_devnet2 → RDS 복제
node scripts/deploy-aws.mjs --web-origin=https://<프로젝트>.vercel.app
```

`deploy-db.mjs`가 **새로 시딩하지 않고 복제하는** 이유는 PB 계정의 복구 시크릿이
`pb_accounts`에 있기 때문입니다. 빈 DB에 시딩하면 같은 주소로 새 PB 계정이 생기고,
풀에 이미 들어간 은닉 잔액이 옛 계정에 묶여 I3(풀 보유량 == 은닉 잔액 합)가
깨집니다. 온체인이 완전히 새것일 때만 `--fresh`를 씁니다.

| 명령                                              | 용도                  |
| ------------------------------------------------- | --------------------- |
| `node scripts/deploy-aws.mjs --only=image,app`    | 코드만 다시 배포      |
| `node scripts/deploy-aws.mjs --web-origin=…`      | CORS 허용 오리진 변경 |
| `node scripts/deploy-aws.mjs --status`            | 서비스·DB 상태        |
| `node scripts/deploy-aws.mjs --destroy --confirm` | RDS·App Runner 삭제   |

비밀(개인키·니모닉·`KEYSTORE_MASTER_KEY`·`JWT_SECRET`·DB URL)은
SSM SecureString(`/chak/prod/*`)에 들어가고 컨테이너가 실행 시 읽습니다. 이미지에는
`.env`가 들어가지 않습니다(`.dockerignore`).

#### 2. 프런트 → Vercel

Vercel 환경변수에 API 주소를 넣고 배포합니다. 끝에 `/api`를 붙이지 않습니다.

```text
VITE_API_URL=https://<id>.<region>.awsapprunner.com
```

배포 후 나온 Vercel 주소로 `--web-origin`을 한 번 더 실행해 CORS를 맞춥니다.

#### 알아 둘 것

- **RDS가 퍼블릭입니다.** App Runner는 송신 IP가 고정되지 않아 보안 그룹으로
  좁힐 수 없습니다(VPC 커넥터를 붙이면 가능하지만, 그 순간 RPC·PB로 나가는
  트래픽에 NAT 게이트웨이가 필요해집니다). 대신 32바이트 난수 비밀번호와
  `rds.force_ssl=1`, 그리고 클라이언트 쪽 `sslmode=verify-full`로 막았습니다.
  운영으로 갈 때 가장 먼저 바꿀 지점입니다.
- **비용**: 유휴 시 RDS db.t4g.micro(~$13/월) + App Runner 메모리 2GB(~$10/월).
  App Runner는 요청을 처리하는 동안만 vCPU를 과금하는데, **SSE 연결이 열려 있으면
  그동안 계속 활성으로 봅니다** — 운영자 콘솔을 하루 종일 띄워 두면 vCPU 요금이
  붙습니다. 시연이 없을 때는 `--destroy`로 내리거나 콘솔 탭을 닫아 두세요.
- 헬스체크는 TCP입니다. `/health`로 잡으면 RPC나 PB가 잠깐 흔들릴 때 컨테이너가
  재시작됩니다.

### Vercel 배포 (설정 상세)

루트의 `vercel.json`은 pnpm 워크스페이스에서 `@chak/web`만 빌드하고
`apps/web/dist`를 공개합니다. Vercel 프로젝트의 Root Directory는 저장소 루트(`.`)로
두고, Production·Preview·Development 환경에 다음 값을 추가합니다.

```text
VITE_API_URL=https://api.example.com
```

값은 끝에 `/api`를 붙이지 않습니다. 클라이언트가 `VITE_API_URL`에 `/health`,
`/auth/login` 등을 바로 붙입니다. API에는 쉼표로 구분한 정확한 웹 오리진을 설정합니다.

```text
CORS_ORIGINS=https://app.example.com,https://staging.example.com
```

`NODE_ENV=production`인 API는 `CORS_ORIGINS`가 없으면 시작하지 않습니다. API는 SSE와 긴 처리 요청을 사용하므로
Vercel rewrite로 우회시키지 않고 HTTPS API 도메인을 직접 호출합니다.

> 기술명세 §13은 역할별로 앱 3개(`web-user` `web-merchant` `web-admin`)를 두는
> 구조였습니다. 시연자가 URL 하나만 넘기면 되도록 통합 앱(`apps/web`) 하나로
> 합쳤고, 옛 3앱은 삭제했습니다.

컨트랙트는 데브넷에 **이미 배포되어 있고** 주소가 `.env`에 채워져 있습니다.
재배포가 필요하면:

```bash
set -a && . .env && set +a
cd contracts
forge script script/Deploy.s.sol:Deploy --rpc-url $RPC_URL --broadcast --slow
# 출력된 주소를 .env에 반영한 뒤
forge script script/Seed.s.sol:Seed --rpc-url $RPC_URL --broadcast --slow
```

## 검증

```bash
pnpm contracts:test              # 65 tests (unit·fuzz·invariant·policy)
pnpm e2e                         # 66 checks — 충전·결제·정산·출금·취소 4분기·경합
pnpm contracts:verify-policy     # 11 checks — 배포된 컨트랙트에 정책 차단 시나리오 실행
pnpm demo:reset                  # 시연 반복용 초기화 (I1 → 0 == 0)
```

`verify-policy`는 **브로드캐스트 없이 포크 위에서 시뮬레이션**하므로 체인 상태를
바꾸지 않습니다. 단위 테스트가 갓 배포한 로컬 컨트랙트를 보는 것과 달리, 이
스크립트는 실제 시연에 쓰는 컨트랙트·명부·롤 상태를 그대로 검사합니다. 실패 시
exit code 1이라 CI에 그대로 물릴 수 있습니다.

## 로컬 체인으로 전 플로우 테스트 (데브넷 불필요)

데브넷 없이 **내 컴퓨터 안에서** 컨트랙트 배포부터 결제·정산·취소까지 전부 돌립니다.
데브넷이 죽었거나, 상태를 마음껏 망가뜨려 보고 싶거나, 오프라인일 때 씁니다.

```bash
pnpm db:up            # Postgres (한 번만)
pnpm local:up         # anvil 기동 + 컨트랙트 배포 + 온체인/DB 시딩 + .env.local 작성

ENV_FILE=.env.local pnpm dev    # API + 앱

pnpm local:e2e              # 실행 결과에 실제 check 수 출력
pnpm local:verify-policy    # 11 checks
pnpm local:down             # anvil 종료
```

`local:up`은 **체인과 DB를 항상 함께 초기화**합니다. 은닉 기장은 체인 상태와
1:1로 대응하므로(I3) 한쪽만 리셋하면 즉시 불일치가 납니다. 로컬 DB는
`chak_local`로 분리되어 데브넷 데모 데이터(`chak`)를 건드리지 않고, 설정도
`.env.local`에만 쓰므로 `.env`는 그대로 남습니다.

**되는 이유**: `.env`의 니모닉이 anvil 기본 니모닉과 같고, D1 모델에서 트랜잭션을
제출하는 주소는 idx 0–5(배포자·운영자·릴레이어·풀·감사자)뿐입니다. anvil이 기본으로
채워 주는 계정으로 충분합니다.

**데브넷과 다른 점은 시퀀서 허용 목록이 없다는 것 하나**입니다(anvil은 누구나 제출
가능). 그 정책은 spec §2.2 Q0에서 실측 확인됐고, 나머지 온체인 정책은 전부 컨트랙트
훅에 있으므로 로컬에서도 동일하게 동작합니다 — `local:verify-policy` 11건이 이를
매번 확인합니다.

## 구성

|            |                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------ |
| 체인       | OP Stack 데브넷 `toss-0`, chainId **420120181**, 1초 블록                                        |
| 컨트랙트   | `KRWMock` `KYCRegistry` `MerchantRegistry` `LocalCurrencyToken` `SubsidyTreasury` `ChakExchange` |
| 백엔드     | Fastify + Postgres, 상태머신 5종 + 복구 스윕                                                     |
| 프라이버시 | `PrivacyPort` + Mock/PB 어댑터. PB는 SDK·풀·릴레이·AuditGateway 실연동                           |
| 프론트     | 단일 PWA (`apps/web`) — `/user` `/merchant` `/admin`                                             |

### 데모 규모 — 사용자 5인 로테이션 (spec §2.5)

지갑 18개를 데브넷 니모닉 index 10–27에서 파생합니다. 사용자·가맹점 지갑은
**트랜잭션을 제출하지 않고** 토큰만 보유하며, 모든 승인은 EIP-2612 `permit`으로
처리하고 제출은 허용 목록 내 릴레이어가 대행합니다 (spec D1/D2).

**세 앱 모두 페르소나를 고르는 화면이 없습니다** — 게이트를 지나면 그 역할의 첫
페르소나로 바로 열립니다(사용자 앱 `김민수`, 가맹점 앱 `동네슈퍼`, 운영자 콘솔
`조폐공사 운영자`). 다른 사람으로 보려면 화면이 아니라 데이터 쪽에서 바꿉니다.
`pnpm demo:reset`으로 초기 상태를 복원해 반복 시연할 수 있습니다.

### 계정 즉석 생성 (런타임 프로비저닝)

미리 만들어 둔 9인 외에 사용자·가맹점을 그 자리에서 만들 수 있습니다. 시드
스크립트가 하는 일을 요청 하나로 그대로 수행합니다. **앱에는 입구가 없습니다** —
페르소나를 고르는 화면을 걷어내면서 '새 계정 만들기'도 함께 사라졌으므로,
`POST /personas`를 직접 부르는 경로만 남았습니다.

| 대상   | 단계                                                                                 |
| ------ | ------------------------------------------------------------------------------------ |
| 사용자 | 지갑 2개 파생·암호화 저장 → KYC 등록 → `linkedPayer` 연결 → mKRW 온램프 → permit 2건 |
| 가맹점 | 지갑 2개 파생·암호화 저장 → 가맹점 명부 등록 → permit 3건                            |

온체인 트랜잭션이 3~5건이라 데브넷 기준 10초 안팎이 걸립니다. `POST /personas`가
토큰을 먼저 주고(202) 진행은 백그라운드로 돌며, 앱은 `GET /personas/:id/provisioning`을
폴링해 단계를 그대로 보여 줍니다. 각 단계는 온체인 상태를 먼저 확인하는 멱등
연산이라 서버가 중간에 죽어도 복구 스윕이 이어서 끝냅니다.

- HD 인덱스는 시드 블록(사용자 10~, 가맹점 20~) 뒤부터 자동 할당됩니다
- 계정 총량 상한은 `DEMO_MAX_ACTORS`(기본 60)
- `pnpm demo:reset`은 이렇게 만든 계정을 삭제해 페르소나를 9인으로 되돌립니다
- **페르소나 층에는 비밀번호가 없습니다** — `/auth/login`은 누구든 아무 페르소나나
  고를 수 있습니다. 화면에서 고르는 길은 없앴지만 API는 그대로이므로, 그 앞의 데모
  게이트가 유일한 문입니다 — 계정 없이는 두 경로 모두 401입니다
  (아래 [접근 통제](#접근-통제))

## 핵심 불변식

| ID     | 내용                                            | 확인 위치                                            |
| ------ | ----------------------------------------------- | ---------------------------------------------------- |
| **I1** | `mKRW.balanceOf(Exchange) == LCT.totalSupply()` | 운영자 콘솔 게이지 · Foundry invariant · E2E 매 단계 |
| **I2** | 개인 지갑에는 LCT가 존재할 수 없다              | 전송 훅이 구조적으로 보장                            |
| **I3** | 풀 보유량 == 은닉 잔액 합                       | `/admin/metrics`                                     |
| **I4** | 누적 보조금 == 충전액의 할인율 몫               | Foundry invariant                                    |

**I1이 "대사 업무 소멸" 가설의 온체인 증거물입니다.** Mock mKRW는 Exchange로의
임의 직접 입금을 차단하고, charge/cancel 또는 SubsidyTreasury 경로만 허용합니다.
따라서 일반 ERC-20 donation으로도 이 등호를 깨뜨릴 수 없습니다.

## Privacy Boost

기본값은 빠른 로컬 개발용 **Mock 어댑터**입니다:

- `shield` / `unshield` — 실제 온체인 LCT 이동, 공개
- `send` (결제·정산 전 취소) — DB 기장만, **온체인에 아무것도 남지 않음**

따라서 결제는 블록 익스플로러에서 조회되지 않고 감사 뷰에서만 평문으로 보입니다.
Mock 감사 조회도 감사자 EOA가 결과 digest를 온체인에 기록한 뒤에만 반환됩니다.
은닉 전송 직전에는 KYC·가맹점 활성·동결·pause 정책을 다시 확인하므로 DB 기장이
ERC-20 전송 훅을 우회하지 않습니다.

`PRIVACY_ADAPTER=pb`는 `@sunnyside-io/privacy-boost`를 사용합니다. 계정 키는 커스터디
지갑 서명으로 파생하고 복구 니모닉은 AES-256-GCM으로 DB에 저장합니다. Shield는
사용자 EIP-2612 승인 → 허용 목록의 PB relayer가 LCT를 인수 → PB가 만든 deposit
calldata를 같은 relayer가 제출하는 방식이라, 사용자 EOA가 직접 트랜잭션을 보내지
않습니다. Send/unshield는 PB request ID와 결과를 `pb_operations`에 먼저 기록하고,
응답이 유실되면 인덱서 이력으로 대조해 중복 제출을 막습니다. 감사 조회는 등록된
감사자 EOA의 EIP-712 서명과 PB AuditGateway를 사용합니다.

`/api/v1/audit/*`는 세 겹으로 막혀 있습니다 — `X-Admin-Key`(서버 운영자 키),
감사자 EIP-712 서명, 그리고 AuditGateway의 온체인 `isAuditor` 확인입니다. 키는
백엔드에서만 씁니다(`PB_ADMIN_KEY`, secret manager 주입). 프런트로 나가지 않으며,
운영자 콘솔의 활동 로그도 `adminkey`가 들어간 키 이름을 `[REDACTED]`로 가립니다
(`apps/api/src/realtime/activity.ts`). 열람 증적은 PB가 자기 AuditGateway에
남기고, Mock 프로파일에서는 감사자 EOA가 `logAuditRead`로 직접 남깁니다.

PB 프로파일에 필요한 설정은 다음과 같습니다. PB 풀에 LCT를 토큰으로 등록하고,
`AUDITOR_ADDR`도 AuditGateway에 등록해야 합니다. LCT는 이 설정으로 다시 배포해
`privacyPool`과 `privacyRelayer`가 정확히 배선되어 있어야 합니다. 이 PoC의 I3는
pool 보유량과 은닉 잔액 합의 등호이므로 PB 앱의 shield/transfer/unshield fee는 0으로
설정합니다. 어댑터는 shield/unshield 완료 뒤 이 등호가 인덱서에 반영될 때까지 기다립니다.

```bash
PRIVACY_ADAPTER=pb
PB_SERVER_URL=http://127.0.0.1:8080
PB_APP_ID=app_...
PB_ADMIN_KEY=...                 # 감사 API용; 백엔드 전용, secret manager 주입
PB_AUDIT_GATEWAY=0x...           # 지정 시 부팅 때 감사자 등록까지 검증
PRIVACY_POOL_ADDR=0x...          # PB가 보고하는 실제 pool
PB_RELAYER_PK=0x...              # shield calldata 제출자
PB_ALLOW_PLAINTEXT=false         # 암호화 transport를 기본으로 강제
PB_TIMEOUT_MS=180000

# 선택: PB API-secret의 full-session token exchange
PB_CLIENT_ID=...
PB_CLIENT_SECRET=...
```

`PB_CLIENT_ID`/`PB_CLIENT_SECRET`은 반드시 쌍으로 설정되며 브라우저로 전달되지
않습니다. rc.6 SDK에서는 Phase-A wallet bootstrap에 별도 app credential을 넣을 수
없으므로 PB 앱에서 `app_id_only`도 활성 상태여야 합니다. 이후 full-session token은
API secret을 포함해 PB의 WASM 암호화 transport로 교환됩니다. PB SDK가 bootstrap
credential 표면을 제공하면 `app_id_only` 요구를 제거할 수 있습니다.

부팅 시 서버 chain ID, server/pool 주소, LCT `privacyPool`, LCT `privacyRelayer`, 그리고
`PB_AUDIT_GATEWAY`가 주어진 경우 감사자 등록을 교차 검증합니다. 하나라도 다르면
Mock으로 대체하지 않고 실패합니다. `/health`의 `privacy` 필드에서 현재 어댑터와
검증된 주소를 확인할 수 있습니다.

## 검증

```bash
pnpm typecheck
pnpm test                         # Vitest: 멱등 privacy ledger + crash failpoints
pnpm contracts:test               # 단위·정책·1000×50 invariant 캠페인
cd contracts && forge fmt --check
pnpm --filter @chak/web test:e2e  # Chromium desktop/mobile Playwright
```

상태머신 recovery drill은 `CHAOS_FAILPOINT=<point>`로 외부 효과 직후 프로세스를
SIGKILL할 수 있습니다. 지원 지점은
`apps/api/src/lib/chaos.ts`의 `CHAOS_POINTS`가 단일 진실 원천입니다.

## 미확정 사항

`docs/implementation-spec.md` §16 참조. Q0(시퀀서 게이팅)과 Q6(PB SDK/릴레이
표면)은 실제 검증으로 해소했습니다. rc.6의 API-secret bootstrap 제약과 운영 TEE/
프루버 배포 검증은 외부 배포 조건으로 별도 추적합니다.
