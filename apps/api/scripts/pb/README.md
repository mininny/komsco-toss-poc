# Privacy Boost 통합 스파이크

`PbPrivacyPort`를 쓰기 전에 "무엇이 실제로 되는가"를 확인한 일회성 스크립트들.
운영 코드가 아니라 근거 자료다. PB 로컬 스택(`make dev-up`)과 `.env.pb`가 필요하다.

    set -a && . ./.env.pb && set +a
    cd apps/api && APP_ID=$PB_APP_ID node scripts/pb/04-relay-shield.mjs

| 스크립트 | 확인한 것 | 결과 |
|---|---|---|
| `01-direct-shield.mjs` | SDK 기본 경로(shield/send/unshield/balance) | 훅 있는 ERC20을 PB 풀이 받는다. 단 shield는 **소유자 EOA가 제출** |
| `02-unshield.mjs` | 부분 인출 | 전액 인출은 실패(수수료), 부분 인출은 성공. 제출자는 **PB 릴레이어** |
| `03-audit.mjs` | 감사 조회 | EIP-712 + admin key 경로 도달. AuditGateway에 감사자 등록 필요 |
| `04-relay-shield.mjs` | **릴레이 예치** | 우리 릴레이어가 예치자가 되어도 노트는 사용자에게 귀속 ✅ |
| `05-balance-check.mjs` | 계정별 잔액·내역 | 에폭 처리 후 잔액 반영 확인용 |

핵심 결론: 사용자·가맹점 지갑은 가스도 제출 권한도 필요 없다(D1/D2 유지).
