import { useEffect, useState } from 'react';
import { GATE_EXPIRED_EVENT, api, getGateUser, Ic, signOutDemo } from '@chak/ui';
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
    ['/merchant', '🏪', '가맹점 앱', 'QR 발급 · 결제 알림 · 환불 승인 · 정산'],
    ['/admin', '🏛', '운영자 콘솔', '담보 게이지 · 감사 뷰 · 명부 · 리포트'],
  ];
  const realPb = health?.privacyAdapter === 'pb' && health?.privacy?.adapter === 'pb' && health?.privacy?.ready;

  return (
    <div className="site">
      <div className="topbar">
        <div className="brand">
          <div className="brand__mark">지</div>
          <div>
            <div className="brand__name">지역화폐 디지털화 PoC</div>
            <div className="brand__sub">지역사랑상품권 QR Pay 토큰화</div>
          </div>
        </div>

        {/* 데모 계정 — 로그아웃하면 현관(DemoGate)으로 돌아간다 */}
        <div className="gate-chip">
          <Ic n="user" className="ic sm" />
          <b>{getGateUser() ?? '데모 계정'}</b>
          <button
            className="mini-btn"
            onClick={() => {
              signOutDemo();
              window.dispatchEvent(new Event(GATE_EXPIRED_EVENT));
            }}
          >
            로그아웃
          </button>
        </div>
      </div>

      <div className="stage">
        <div className="landing">
          <div className="landing__hero">
            <h1>
              충전부터 결제·정산·취소까지
              <br />
              <span className="hl">장부 하나</span>로 끝냅니다
            </h1>
            <p>
              발행량과 담보가 항상 일치하므로 대사 업무가 사라지고, 결제는 풀 안에서 은닉되어
              블록 익스플로러에 남지 않습니다. 아래에서 시연할 화면을 고르세요.
            </p>
            <div className="landing__tags">
              <span className="tag">
                <span className="dot" />
                즉시 정산 (D+0)
              </span>
              <span className="tag">
                <span className="dot" />
                담보 1:1 고정
              </span>
              <span className="tag">
                <span className="dot" />
                결제 은닉 · 감사 가능
              </span>
            </div>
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
                <span style={{ flex: 1, minWidth: 0 }}>
                  <h4>{title}</h4>
                  <p>{sub}</p>
                </span>
                <Ic n="chevron" className="ic sm chev" />
              </a>
            ))}
          </div>

          <div className="health">
            {err && (
              <span className="tag">
                <span className="dot bad" />
                백엔드에 연결할 수 없습니다 — {err}
              </span>
            )}
            {health && (
              <>
                <span className="hk">체인</span>
                <span className="hv">
                  {health.chainId} · block {health.block}
                </span>
                <span className="hk">프라이버시 어댑터</span>
                <span className="hv">{realPb ? 'Privacy Boost · REAL' : 'Mock · 개발용'}</span>
                <span className="hk">상태</span>
                <span className="hv">{health.ok && realPb ? 'PB ready' : health.ok ? 'mock mode' : 'db down'}</span>
              </>
            )}
            {!health && !err && <span className="hv">백엔드 확인 중…</span>}
          </div>
        </div>
      </div>

      <div className="foot">지역사랑상품권 QR Pay 토큰화 PoC</div>
    </div>
  );
}
