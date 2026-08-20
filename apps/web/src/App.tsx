import { useEffect, useState } from 'react';
import {
  DemoGate, GATE_EXPIRED_EVENT, InstallPrompt, getGateToken, pinnedRole, setActiveRole,
  verifyGate, type Role,
} from '@chak/ui';
import { Landing } from './routes/Landing.tsx';
import { Stage } from './routes/Stage.tsx';
import { UserApp } from './routes/User.tsx';
import { MerchantApp } from './routes/Merchant.tsx';
import { AdminApp } from './routes/Admin.tsx';

/**
 * 앱 셸.
 *
 * 사용자·가맹점·운영자 3개 앱을 하나의 오리진으로 합쳤다. 시연자가 넘길 URL이
 * 하나뿐이고, 홈 화면에 한 번만 추가하면 되며, 휴대폰 2대(사용자 1대·가맹점
 * 1대)로 같은 주소를 열어 역할만 다르게 고를 수 있다.
 *
 * 토큰은 역할별로 분리 저장되므로(packages/ui/src/api.ts) 한 브라우저에서
 * 세 역할로 동시에 로그인한 채 탭만 바꿔도 세션이 서로를 밀어내지 않는다.
 *
 * 라우터는 의존성 없이 History API만 쓴다 — 경로가 4개뿐이라 라우팅 라이브러리를
 * 들일 이유가 없다.
 *
 * 모든 경로 앞에 데모 게이트가 있다. 계정 없이는 역할 선택 화면조차 그리지 않고,
 * 서버도 같은 토큰을 요구하므로(apps/api/src/server.ts) 주소를 직접 쳐도 같다.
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
  // 저장된 토큰이 있으면 서버에 한 번 물어보고 연다. 만료된 토큰으로 들어와
  // 첫 화면에서 401이 쏟아지는 것보다, 잠깐 기다렸다 로그인 화면을 주는 편이 낫다.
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

  // 토큰 만료는 어느 화면에서든 발생한다 — api()가 쏘는 이벤트 하나로 받는다
  useEffect(() => {
    const onExpired = () => setGate('locked');
    window.addEventListener(GATE_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(GATE_EXPIRED_EVENT, onExpired);
  }, []);

  // 오리진이 한 역할에 고정된 배포에서는 경로와 무관하게 그 앱만 띄운다.
  // (역할 선택 화면·역할 전환도 사라진다 — packages/ui/src/api.ts)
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

  // 나란히 보기는 역할이 아니라 세 앱을 얹는 틀이다 — 고정 오리진에서는 뜻이 없다
  if (!pinned && path === '/stage') return <Stage />;

  // api()가 어느 역할의 토큰을 쓸지 렌더 전에 확정해야 한다.
  // (effect로 미루면 첫 요청이 이전 역할의 토큰으로 나간다)
  if (role) setActiveRole(role);

  if (!role) {
    return (
      <>
        <Landing />
        {/* 설치 안내는 랜딩에서만. 역할 화면에서는 하단 탭바 위에 겹쳐서 탭을 먹는다 */}
        <InstallPrompt />
      </>
    );
  }

  if (role === 'user') return <UserApp />;
  if (role === 'merchant') return <MerchantApp />;
  return <AdminApp />;
}
