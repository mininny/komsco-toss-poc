// 빌드 산출물을 다시 만들지 않고 API 주소를 바꿔야 할 때만 채운다.
// 비워 두면 같은 오리진의 /api를 쓴다 (권장 — 기기별 설정이 필요 없다).
//
//   window.__CHAK__ = { apiUrl: 'https://api.example.com' };
window.__CHAK__ = {};
