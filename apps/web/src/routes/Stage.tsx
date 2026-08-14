import { useState } from 'react';
import { Ic } from '@chak/ui';
import { navigate } from '../App.tsx';

/**
 * 나란히 보기 — 사용자·가맹점 화면을 한 화면에 놓고 시연한다.
 *
 * 결제는 두 사람이 주고받는 일이라 한쪽 화면만 보면 절반만 보인다. 여기서는
 * 가맹점이 QR을 띄우고 사용자가 찍는 순간, 두 화면이 동시에 바뀌는 것을 그대로
 * 보여 준다. 운영자 콘솔은 필요할 때만 아래로 펼친다 — 폭이 1200px이라 폰 두 대
 * 옆에 나란히 두면 어느 노트북에서도 잘린다.
 *
 * 세 앱을 한 React 트리에 함께 렌더하지 않고 iframe으로 얹는 이유:
 * api()가 쓰는 activeRole이 모듈 전역이라(packages/ui/src/api.ts) 같은 문서 안에서
 * 두 앱이 동시에 살면 서로의 토큰으로 요청이 나간다. iframe은 문서마다 JS 컨텍스트가
 * 분리되므로 그 충돌이 원천적으로 없고, localStorage는 공유하므로 역할별로 저장된
 * 세션은 그대로 쓰인다. 세 앱의 코드는 한 줄도 고치지 않는다.
 */

const FRAMES = [
  { role: 'user', label: '사용자', sub: '충전 · QR 결제 · 취소 요청' },
  { role: 'merchant', label: '가맹점', sub: 'QR 발급 · 결제 알림 · 정산' },
] as const;

export function Stage() {
  const [showAdmin, setShowAdmin] = useState(false);

  return (
    <div className="site">
      <div className="topbar">
        <div className="brand">
          <div className="brand__name">나란히 보기</div>
        </div>
        <div className="stage-actions">
          <button className="mini-btn" onClick={() => navigate('/')}>
            <Ic n="back" className="ic sm" />
            앱 선택으로
          </button>
          <button
            className={`mini-btn ${showAdmin ? '' : 'primary'}`}
            onClick={() => setShowAdmin((v) => !v)}
          >
            <Ic n={showAdmin ? 'close' : 'grid'} className="ic sm" />
            {showAdmin ? '운영자 콘솔 닫기' : '운영자 콘솔 보기'}
          </button>
        </div>
      </div>

      <div className="stage">
        <div className="stage-wrap">
          <div className="stage-phones">
            {FRAMES.map((f) => (
              <section key={f.role} className="stage-frame">
                <header>
                  <b>{f.label}</b>
                  <span>{f.sub}</span>
                </header>
                {/* allow="camera": QR 스캔은 상위 문서의 권한을 물려받지 않는다 */}
                <iframe
                  title={`${f.label} 화면`}
                  src={`/${f.role}?embed=1`}
                  allow="camera"
                  className="stage-phone"
                />
              </section>
            ))}
          </div>

          {showAdmin && (
            <section className="stage-frame stage-frame--console">
              <header>
                <b>운영자 콘솔</b>
                <span>담보 게이지 · 감사 로그 · 명부</span>
              </header>
              <iframe title="운영자 콘솔" src="/admin?embed=1" className="stage-console" />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
