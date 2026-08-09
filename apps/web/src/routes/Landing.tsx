import { useEffect, useState } from 'react';
import { api } from '@chak/ui';
import { navigate } from '../App.tsx';

/** 역할 선택 — 시연자가 기기마다 어떤 화면을 열지 고르는 첫 화면 */
export function Landing() {
  const [health, setHealth] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api('/health')
      .then(setHealth)
      .catch((e) => setErr(e.message));
  }, []);

  const roles: [string, string, string, string][] = [
    ['/user', '👛', '사용자 앱', '충전 · QR 결제 · 취소 요청'],
    ['/merchant', '🏪', '가맹점 앱', 'QR 발급 · 결제 알림 · 승인 · 정산'],
    ['/admin', '🏛', '운영자 콘솔', '담보 게이지 · 감사 뷰 · 명부 · 리포트'],
  ];

  return (
    <div className="landing">
      <div>
        <div className="landing-hero">지역사랑상품권</div>
        <div className="small muted mt">QR Pay 토큰화 PoC</div>
      </div>

      <div className="role-list">
        {roles.map(([href, emoji, title, sub]) => (
          <a
            key={href}
            className="role-card"
            href={href}
            onClick={(e) => {
              e.preventDefault();
              navigate(href);
            }}
          >
            <span className="role-emoji">{emoji}</span>
            <span style={{ flex: 1 }}>
              <span style={{ display: 'block', fontWeight: 700 }}>{title}</span>
              <span className="tiny muted">{sub}</span>
            </span>
            <span className="muted chev">›</span>
          </a>
        ))}
      </div>

      <div className="card">
        {err && <div className="badge err">백엔드에 연결할 수 없습니다 — {err}</div>}
        {health && (
          <div className="col" style={{ gap: 6 }}>
            <div className="row">
              <span className="tiny muted">체인</span>
              <span className="tiny mono">
                {health.chainId} · block {health.block}
              </span>
            </div>
            <div className="row">
              <span className="tiny muted">프라이버시 어댑터</span>
              <span className="badge brand">{health.privacyAdapter}</span>
            </div>
          </div>
        )}
        {!health && !err && <div className="muted small">백엔드 확인 중…</div>}
      </div>
    </div>
  );
}
