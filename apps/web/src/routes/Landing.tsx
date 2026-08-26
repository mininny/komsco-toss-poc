import { getGateUser, Ic } from '@chak/ui';
import { navigate } from '../App.tsx';
import { leaveDemo } from '../session.ts';

/** Role picker — the first screen, where the presenter chooses what each device opens */
export function Landing() {
  // The three role names say what they open. Only the side-by-side frame,
  // which is not a role, still needs a line explaining itself.
  const roles: [string, string, string?][] = [
    ['/user', '사용자 앱'],
    ['/merchant', '가맹점 앱'],
    ['/admin', '운영자 콘솔'],
    ['/stage', '나란히 보기', '사용자·가맹점을 한 화면에 · 운영자 콘솔 토글'],
  ];

  return (
    <div className="site">
      <div className="topbar">
        <div className="brand">
          <div className="brand__name">지역화폐 디지털화 PoC</div>
        </div>

        {/* Signed-in account — signing out returns to the front door (DemoGate) */}
        <div className="gate-chip">
          <Ic n="user" className="ic sm" />
          <b>{getGateUser() ?? '계정'}</b>
          <button className="mini-btn" onClick={leaveDemo}>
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
                  {sub && <p>{sub}</p>}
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
