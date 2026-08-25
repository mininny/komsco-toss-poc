import { useEffect, useState } from 'react';
import {
  DemoGate,
  GATE_EXPIRED_EVENT,
  InstallPrompt,
  getGateToken,
  pinnedRole,
  setActiveRole,
  verifyGate,
  type Role,
} from '@chak/ui';
import { Landing } from './routes/Landing.tsx';
import { Stage } from './routes/Stage.tsx';
import { UserApp } from './routes/User.tsx';
import { MerchantApp } from './routes/Merchant.tsx';
import { AdminApp } from './routes/Admin.tsx';

/**
 * App shell.
 *
 * User, merchant, and admin apps share one origin: one URL to hand out, one
 * home-screen install, and two phones opening the same address as different
 * roles.
 *
 * Tokens are stored per role (packages/ui/src/api.ts), so all three can be
 * signed in at once in one browser without evicting each other.
 *
 * Routing is the History API alone — four paths do not justify a router.
 *
 * The demo gate fronts every path, and the server demands the same token
 * (apps/api/src/server.ts), so typing a URL directly changes nothing.
 */

const ROUTES: Record<string, Role> = {
  '/user': 'user',
  '/merchant': 'merchant',
  '/admin': 'admin',
};

/** 제품 배경(--p-bg) — 앱을 띄운 동안 문서 크롬이 쓰는 색 */
const APP_CHROME = '#F2F4F6';

export function navigate(path: string) {
  history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function App() {
  const [path, setPath] = useState(() => window.location.pathname);
  // Verify a stored token with the server before opening. A brief wait then a
  // login screen beats a first screen flooded with 401s from an expired token.
  const [gate, setGate] = useState<'checking' | 'locked' | 'open'>(() =>
    getGateToken() ? 'checking' : 'locked',
  );

  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (gate !== 'checking') return;
    let alive = true;
    void verifyGate().then((name) => {
      if (alive) setGate(name ? 'open' : 'locked');
    });
    return () => {
      alive = false;
    };
  }, [gate]);

  // Expiry can strike on any screen — caught through the one event api() fires
  useEffect(() => {
    const onExpired = () => setGate('locked');
    window.addEventListener(GATE_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(GATE_EXPIRED_EVENT, onExpired);
  }, []);

  // A deployment pinned to one role renders that app regardless of path.
  // (The picker and role switching disappear too — packages/ui/src/api.ts)
  const pinned = pinnedRole();
  const role = pinned ?? ROUTES[path];
  const inApp = !!role && gate === 'open';

  /**
   * 앱을 띄우는 동안에는 문서 크롬도 제품 색을 쓴다.
   *
   * 앱 안쪽은 시스템 테마와 무관하게 늘 라이트인데, 문서 배경과 theme-color는
   * 다크 모드에서 #0B111B였다. 아이폰에서는 그 색이 두 군데로 새어 나온다 —
   * 사파리가 자기 하단 툴바를 theme-color로 칠하고, 위아래로 튕기는(러버밴드)
   * 여백에는 body 배경이 비친다. 흰 앱 아래에 까만 띠가 깔리던 이유다.
   *
   * 데스크톱 창틀(.app-shell)은 건드리지 않는다 — 거기서는 body를 셸이 덮으므로
   * 바깥이 시스템 테마를 따르던 원래 의도가 그대로 남는다.
   */
  useEffect(() => {
    if (!inApp) return;
    const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
    const before = metas.map((m) => m.content);
    document.body.classList.add('in-app');
    metas.forEach((m) => (m.content = APP_CHROME));
    return () => {
      document.body.classList.remove('in-app');
      metas.forEach((m, i) => (m.content = before[i]!));
    };
  }, [inApp]);

  if (gate === 'checking') return <div className="gate" />;
  if (gate === 'locked') return <DemoGate onUnlocked={() => setGate('open')} />;

  // Side-by-side is a frame holding three apps, not a role — moot on a pinned origin
  if (!pinned && path === '/stage') return <Stage />;

  // Which role's token api() uses must be settled before render; deferring to
  // an effect sends the first request with the previous role's token.
  if (role) setActiveRole(role);

  if (!role) {
    return (
      <>
        <Landing />
        {/* Install prompt on the landing page only — on role screens it covers the bottom tab bar and eats taps */}
        <InstallPrompt />
      </>
    );
  }

  if (role === 'user') return <UserApp />;
  if (role === 'merchant') return <MerchantApp />;
  return <AdminApp />;
}
