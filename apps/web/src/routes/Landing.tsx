import { GATE_EXPIRED_EVENT, getGateUser, Ic, signOutDemo } from '@chak/ui';
import { navigate } from '../App.tsx';

/** 역할 선택 — 시연자가 기기마다 어떤 화면을 열지 고르는 첫 화면 */
export function Landing() {
  const roles: [string, string, string][] = [
    ['/user', '사용자 앱', '충전 · QR 결제 · 취소 요청'],
    ['/merchant', '가맹점 앱', 'QR 발급 · 결제 알림 · 환불 승인 · 정산'],
    ['/admin', '운영자 콘솔', '담보 게이지 · 감사 뷰 · 명부 · 리포트'],
    ['/stage', '나란히 보기', '사용자·가맹점을 한 화면에 · 운영자 콘솔 토글'],
  ];

  return (
    <div className="site">
      <div className="topbar">
        <div className="brand">
          <div className="brand__name">지역화폐 디지털화 PoC</div>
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
          <div className="role-list">
            {roles.map(([href, title, sub]) => (
              <a
                key={href}
                className="role-card"
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(href);
                }}
              >
                <span style={{ flex: 1, minWidth: 0 }}>
                  <h4>{title}</h4>
                  <p>{sub}</p>
                </span>
                <Ic n="chevron" className="ic sm chev" />
              </a>
            ))}
          </div>
        </div>
      </div>

      <div className="foot">지역사랑상품권 QR Pay 토큰화 PoC</div>
    </div>
  );
}
