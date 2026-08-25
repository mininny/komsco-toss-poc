import { useState } from 'react';
import { Ic } from '@chak/ui';
import { navigate } from '../App.tsx';

/**
 * Side-by-side — user and merchant screens on one display for the demo.
 *
 * Payment is an exchange between two people, so one screen shows half of it.
 * Here the merchant raises a QR, the user scans, and both screens change at
 * once. The admin console unfolds below only on demand — at 1200px wide it
 * would be cut off on any laptop if placed beside the two phones.
 *
 * iframes rather than one React tree: the activeRole api() reads is a module
 * global (packages/ui/src/api.ts), so two apps alive in one document send
 * requests with each other's tokens. Separate documents mean separate JS
 * contexts and no such clash, while shared localStorage keeps the per-role
 * stored sessions. Not one line of the three apps changes.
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
            <Ic n="back" className="ic sm" />앱 선택으로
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
                {/* allow="camera": QR scanning does not inherit the parent document's permission */}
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
