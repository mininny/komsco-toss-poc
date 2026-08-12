# 지역사랑상품권 QR Pay 토큰화 PoC

기획서·기술계획서 v2를 구현한 PoC입니다. 설계 근거와 상세 명세는
[`docs/implementation-spec.md`](docs/implementation-spec.md)를 참고하세요.

## 실행 (개발)

```bash
pnpm install
pnpm db:up                 # Postgres 16 (:5433)
pnpm demo:seed             # DB 페르소나·지갑 등록
pnpm dev                   # API(:3001) + 통합 앱(:5180) 동시 실행
```

`http://localhost:5180` 하나만 열면 됩니다.

| 경로 | 화면 |
|---|---|
| `/` | 역할 선택 |
| `/user` | 사용자 앱 |
| `/merchant` | 가맹점 앱 |
| `/admin` | 운영자 콘솔 |

프론트는 항상 같은 오리진의 `/api`를 호출하고 개발 서버가 백엔드로 프록시합니다.
따라서 **휴대폰에서 열어도 기기별 설정이 필요 없습니다**.

## 시연 (휴대폰 · PWA)

```bash
pnpm demo:build            # apps/web 빌드
pnpm demo:serve            # 정적 + /api 프록시를 한 오리진(:8080)에서 서빙

# 카메라 QR 스캔에는 HTTPS가 필요합니다 (getUserMedia는 보안 컨텍스트 전용)
pnpm demo:tunnel           # cloudflared tunnel --url http://localhost:8080
```

### 역할별 오리진 분리 — `pnpm demo:serve:split`

한 URL에서 역할을 바꿔 가며 보여 주는 대신, **역할마다 오리진을 따로** 열 수 있습니다.

| 오리진 | 화면 | 바인딩 |
|---|---|---|
| `:8081` | 사용자 앱 | `0.0.0.0` (LAN·터널 공개) |
| `:8082` | 가맹점 앱 | `0.0.0.0` (LAN·터널 공개) |
| `:8083` | 운영자 콘솔 | `127.0.0.1` — **기본적으로 외부에 열리지 않습니다** |

빌드는 하나를 공유합니다. 각 서버가 `/config.js`로 `window.__CHAK__.role`을 주입해
앱을 그 역할에 고정하므로, 역할별로 다시 빌드할 필요가 없습니다.

고정된 오리진에서는
- `/`와 다른 역할 경로는 자기 역할로 302 리다이렉트됩니다 (사용자 URL에서 `/admin`을 눌러도 사용자 앱)
- 상단바의 역할 전환과 역할 선택 화면이 사라집니다
- 매니페스트가 역할별로 바뀌어, 홈 화면에 추가하면 기기마다 다른 이름·아이콘으로 잡힙니다

```bash
pnpm demo:serve:split
cloudflared tunnel --url http://localhost:8081   # 사용자용 휴대폰에 줄 주소
cloudflared tunnel --url http://localhost:8082   # 가맹점용 휴대폰에 줄 주소

ADMIN_HOST=0.0.0.0 pnpm demo:serve:split         # 콘솔까지 외부에 열 때만
PORT_USER=9001 PORT_MERCHANT=9002 pnpm demo:serve:split
```

> 콘솔을 분리해도 **API는 여전히 무인증**입니다. 터널을 열면 누구나
> `POST /auth/login {personaId:"admin"}`으로 운영자 토큰을 받을 수 있습니다.
> 오리진 분리는 화면을 감출 뿐 권한을 막지 못합니다.

터널이 준 HTTPS 주소를 휴대폰에서 열고 **홈 화면에 추가**하면 주소창 없이
전체화면으로 실행됩니다. 사용자용·가맹점용 휴대폰 2대에 같은 주소를 띄우고
역할만 다르게 고르면 실제 결제 장면을 그대로 재현할 수 있습니다.

- 토큰은 역할별로 분리 저장되므로 한 브라우저에서 세 역할 동시 로그인이 됩니다.
- QR 스캔은 **카메라 / 사진 선택 / 페이로드 직접 입력** 3가지를 지원합니다.
  데스크톱만으로 시연할 때는 '사진'(화면 캡처 붙여넣기)이나 '직접 입력'을 씁니다.
- 아이콘 재생성: `pnpm icons`

### 화면 — 디자인 시안 반영

UI는 디자인 시안(`tmp-toss/index.html`)의 토큰·컴포넌트를 그대로 구현했습니다.
디자인 시스템은 `packages/ui/src/styles.css` 한 곳에 있고 2층 구조입니다.

| 층 | 토큰 | 범위 |
|---|---|---|
| 페이지 크롬 | `--canvas` `--ink` `--accent` … | 시연용 바깥 화면. 시스템 테마(라이트/다크)를 따름 |
| 제품 표면 | `--p-bg` `--p-text` `--p-primary` … | 앱 안쪽. 시안대로 **항상 라이트** |

기기 프레임은 **뷰포트에 따라 스스로 벗겨집니다**.

| 뷰포트 | 레이아웃 |
|---|---|
| ≥ 900px (데스크톱 시연) | 시안과 동일한 폰 목업 / 브라우저 목업 안에 렌더링 |
| < 900px (실물 휴대폰) | 프레임·노치·상태바를 벗고 전체화면, 세이프에어리어 적용 |

데스크톱에서는 시안 그대로 보여 주고, 실제 휴대폰에서는 폰 안에 폰이 그려지지
않습니다 — 같은 빌드로 컴퓨터 화면과 실물 기기 시연을 모두 커버합니다(§16 Q9).

사용자·가맹점 앱은 탭바 대신 **화면 스택**(홈 → 충전 → 완료 …)으로 움직입니다.
결제·충전은 한 번에 하나씩 끝내는 흐름이라 중간에 다른 탭으로 새는 길을 두지
않았고, 시안도 그렇게 잡혀 있습니다.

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
pnpm contracts:test              # 61 tests (unit·fuzz·invariant·policy)
pnpm e2e                         # 60 checks — 충전·결제·정산·출금·취소 4분기 전 플로우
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

pnpm local:e2e              # 60 checks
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

| | |
|---|---|
| 체인 | OP Stack 데브넷 `toss-0`, chainId **420120181**, 1초 블록 |
| 컨트랙트 | `KRWMock` `KYCRegistry` `MerchantRegistry` `LocalCurrencyToken` `SubsidyTreasury` `ChakExchange` |
| 백엔드 | Fastify + Postgres, 상태머신 5종 + 복구 스윕 |
| 프라이버시 | `PrivacyPort` 인터페이스 + **Mock 어댑터** (실제 Privacy Boost 서버는 추후 연결) |
| 프론트 | 단일 PWA (`apps/web`) — `/user` `/merchant` `/admin` |

### 데모 규모 — 사용자 5인 로테이션 (spec §2.5)

지갑 18개를 데브넷 니모닉 index 10–27에서 파생합니다. 사용자·가맹점 지갑은
**트랜잭션을 제출하지 않고** 토큰만 보유하며, 모든 승인은 EIP-2612 `permit`으로
처리하고 제출은 허용 목록 내 릴레이어가 대행합니다 (spec D1/D2).

로그인 화면이 페르소나 스위처이며, `pnpm demo:reset`으로 초기 상태를 복원해
반복 시연할 수 있습니다.

### 계정 즉석 생성 (런타임 프로비저닝)

미리 만들어 둔 9인 외에, **로그인 화면의 '새 계정 만들기'로 그 자리에서** 사용자·
가맹점을 만들 수 있습니다. 시드 스크립트가 하는 일을 요청 하나로 그대로 수행합니다.

| 대상 | 단계 |
|---|---|
| 사용자 | 지갑 2개 파생·암호화 저장 → KYC 등록 → `linkedPayer` 연결 → mKRW 온램프 → permit 2건 |
| 가맹점 | 지갑 2개 파생·암호화 저장 → 가맹점 명부 등록 → permit 3건 |

온체인 트랜잭션이 3~5건이라 데브넷 기준 10초 안팎이 걸립니다. `POST /personas`가
토큰을 먼저 주고(202) 진행은 백그라운드로 돌며, 앱은 `GET /personas/:id/provisioning`을
폴링해 단계를 그대로 보여 줍니다. 각 단계는 온체인 상태를 먼저 확인하는 멱등
연산이라 서버가 중간에 죽어도 복구 스윕이 이어서 끝냅니다.

- HD 인덱스는 시드 블록(사용자 10~, 가맹점 20~) 뒤부터 자동 할당됩니다
- 계정 총량 상한은 `DEMO_MAX_ACTORS`(기본 60)
- `pnpm demo:reset`은 이렇게 만든 계정을 삭제해 로그인 목록을 9인으로 되돌립니다
- **인증이 없는 경로입니다** — 기존 `/auth/login`과 마찬가지로 데모 전용이며,
  공개 배포 시 둘 다 막아야 합니다

## 핵심 불변식

| ID | 내용 | 확인 위치 |
|---|---|---|
| **I1** | `mKRW.balanceOf(Exchange) == LCT.totalSupply()` | 운영자 콘솔 게이지 · Foundry invariant · E2E 매 단계 |
| **I2** | 개인 지갑에는 LCT가 존재할 수 없다 | 전송 훅이 구조적으로 보장 |
| **I3** | 풀 보유량 == 은닉 잔액 합 | `/admin/metrics` |
| **I4** | 누적 보조금 == 충전액의 할인율 몫 | Foundry invariant |

**I1이 "대사 업무 소멸" 가설의 온체인 증거물입니다.** 현행은 조폐공사 원장과
은행 통장 2개를 맞춰야 하지만, 여기서는 이 등호가 항상 성립하며 불일치가 발생할
수 있는 상태 자체가 없습니다.

## Privacy Boost

현재는 **Mock 어댑터**로 동작합니다 (은닉 기장 방식):

- `shield` / `unshield` — 실제 온체인 LCT 이동, 공개
- `send` (결제·정산 전 취소) — DB 기장만, **온체인에 아무것도 남지 않음**

따라서 결제는 블록 익스플로러에서 조회되지 않고 감사 뷰에서만 평문으로 보입니다.
실제 PB 서버 연결 시 `packages/privacy/src/mock.ts`를 `PbPrivacyPort`로 교체하며,
`PrivacyPort` 인터페이스를 만족하면 도메인 코드·프론트는 손대지 않습니다.

## 미확정 사항

`docs/implementation-spec.md` §16 참조. Q0(시퀀서 게이팅)은 해소되었고, 남은
아키텍처 리스크는 Q6(PB SDK 표면) 하나입니다.
