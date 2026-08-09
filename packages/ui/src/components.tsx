import { useEffect, useState, type ReactNode } from 'react';
import QRCode from 'qrcode';
import { listPersonas, login, type Persona } from './api.ts';
import type { Toast } from './hooks.ts';

export const won = (v: string | number | bigint | null | undefined) =>
  v === null || v === undefined ? '-' : `${BigInt(v).toLocaleString('ko-KR')}원`;

export const num = (v: string | number | bigint | null | undefined) =>
  v === null || v === undefined ? '-' : BigInt(v).toLocaleString('ko-KR');

export const shortAddr = (a?: string | null) =>
  a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '-';

export interface NavItem {
  id: string;
  label: string;
  badge?: number;
}

/**
 * 앱 셸 — 하나의 레이아웃이 플랫폼에 맞춰 변한다.
 *
 * 목업 프레임(390×844 박스)을 두지 않는다. 데스크톱에서 가짜 휴대폰을 그리면
 * 넓은 화면이 낭비되고, 실제 휴대폰에서는 폰 안에 폰이 그려진다. 대신 같은
 * 컴포넌트가 뷰포트에 따라 두 가지 실제 레이아웃을 만든다.
 *
 *   휴대폰 (<768px)   상단 고정 헤더 + 하단 탭바(엄지 도달 범위) + 세이프에어리어
 *   데스크톱 (≥768px)  상단 고정 헤더 안에 네비게이션, 하단 탭바 없음,
 *                     본문은 max-width로 중앙 정렬
 *
 * `wide`는 표가 많은 운영자 콘솔용으로 본문 폭 상한만 넓힌다.
 */
export function AppShell({
  title,
  subtitle,
  children,
  nav,
  active,
  onNav,
  onExit,
  exitLabel = '전환',
  right,
  wide,
}: {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  nav?: NavItem[];
  active?: string;
  onNav?: (id: string) => void;
  onExit?: () => void;
  exitLabel?: string;
  /** 헤더 우측 슬롯 (역할 전환 등) */
  right?: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className="app" data-has-tabbar={!!nav}>
      <header className="app-head">
        <div className={`app-head-inner ${wide ? 'wide' : ''}`}>
          <div className="app-brand">
            <div className="app-title">{title}</div>
            {subtitle && <div className="tiny muted">{subtitle}</div>}
          </div>

          {/* 데스크톱 네비 — 휴대폰에서는 하단 탭바가 대신한다 */}
          {nav && (
            <nav className="app-nav">
              {nav.map((t) => (
                <button key={t.id} data-on={active === t.id} onClick={() => onNav?.(t.id)}>
                  {t.label}
                  {t.badge ? <span className="nav-badge">{t.badge}</span> : null}
                </button>
              ))}
            </nav>
          )}

          <div className="app-actions">
            {right}
            {onExit && (
              <button className="btn sec sm" onClick={onExit}>
                {exitLabel}
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="app-body">
        <div className={`app-content ${wide ? 'wide' : ''}`}>{children}</div>
      </main>

      {nav && (
        <nav className="tabbar">
          {nav.map((t) => (
            <button key={t.id} data-on={active === t.id} onClick={() => onNav?.(t.id)}>
              {t.label}
              {t.badge ? <span className="nav-badge">{t.badge}</span> : null}
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}

/** @deprecated 레거시 3앱(apps/web-*)이 쓰던 이름. AppShell로 그대로 넘긴다. */
export function Phone({
  title,
  subtitle,
  children,
  tabs,
  active,
  onTab,
  onExit,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  tabs?: NavItem[];
  active?: string;
  onTab?: (id: string) => void;
  onExit?: () => void;
}) {
  return (
    <AppShell
      title={title}
      subtitle={subtitle}
      nav={tabs}
      active={active}
      onNav={onTab}
      onExit={onExit}
    >
      {children}
    </AppShell>
  );
}

export function Card({ title, children, right }: { title?: string; children: ReactNode; right?: ReactNode }) {
  return (
    <div className="card">
      {title && (
        <div className="row">
          <h3 style={{ margin: 0 }}>{title}</h3>
          {right}
        </div>
      )}
      <div style={{ marginTop: title ? 10 : 0 }}>{children}</div>
    </div>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: string }) {
  return (
    <div className="card">
      <div className="stat-label">{label}</div>
      <div className="stat-value" style={tone ? { color: `var(--${tone})` } : undefined}>
        {value}
      </div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export function Toasts({ toasts }: { toasts: Toast[] }) {
  return (
    <div className="toast-wrap">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.tone ?? ''}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function Qr({ value, size = 210 }: { value: string; size?: number }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    QRCode.toDataURL(value, { width: size, margin: 1 }).then(setSrc).catch(() => setSrc(''));
  }, [value, size]);
  if (!src) return <div className="muted small">QR 생성 중…</div>;
  return (
    <div className="qr-box">
      <img src={src} width={size} height={size} alt="QR" style={{ display: 'block' }} />
    </div>
  );
}

/** 데모 페르소나 선택 — 사용자 5인 로테이션 (spec §2.5) */
export function PersonaPicker({
  role,
  onPicked,
  title,
}: {
  role: 'user' | 'merchant' | 'admin';
  onPicked: (p: Persona) => void;
  title: string;
}) {
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [err, setErr] = useState('');

  useEffect(() => {
    listPersonas()
      .then((all) => setPersonas(all.filter((p) => p.role === role)))
      .catch((e) => setErr(e.message));
  }, [role]);

  return (
    <div className="col" style={{ gap: 14 }}>
      <div>
        <div style={{ fontSize: 22, fontWeight: 800 }}>{title}</div>
        <div className="small muted mt">데모 페르소나를 선택하세요</div>
      </div>
      {err && <div className="badge err">{err}</div>}
      <div className="list">
        {personas.map((p) => (
          <button
            key={p.id}
            className="item"
            style={{ textAlign: 'left', color: 'inherit' }}
            onClick={async () => {
              await login(p.slug);
              onPicked(p);
            }}
          >
            <div className="row">
              <div>
                <div style={{ fontWeight: 700 }}>{p.name}</div>
                <div className="tiny muted mono">{shortAddr(p.gov)}</div>
              </div>
              <span className="badge brand">{p.slug}</span>
            </div>
          </button>
        ))}
        {!personas.length && !err && <div className="muted small">불러오는 중…</div>}
      </div>
    </div>
  );
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="small muted">{label}</div>
      {children}
      {hint && <div className="tiny muted">{hint}</div>}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  pending_approval: '가맹점 승인 대기중',
  approved: '승인됨 · 처리 중',
  executing: '처리 중',
  post_shield: '처리 중',
  completed: '완료',
  rejected: '가맹점이 거절',
  expired: '무응답으로 만료',
  failed: '실패',
  preconfirmed: '결제 완료',
  created: '요청됨',
  pb_submitted: '전송 중',
  chain_submitted: '처리 중',
  chain_confirmed: '처리 중',
  shield_submitted: '처리 중',
  unshield_submitted: '처리 중',
  unshielded: '처리 중',
  redeem_submitted: '처리 중',
  submitted: '처리 중',
};

export const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;

export function StatusBadge({ status }: { status: string }) {
  const tone =
    status === 'completed'
      ? 'ok'
      : ['failed', 'rejected', 'expired'].includes(status)
        ? 'err'
        : status === 'pending_approval'
          ? 'warn'
          : 'brand';
  return <span className={`badge ${tone}`}>{statusLabel(status)}</span>;
}

/** 취소 분기 설명 (spec §5.1) */
export const BRANCH_LABEL: Record<string, string> = {
  S1: 'S1 · 정산 전 (풀 내부 역전송)',
  S2: 'S2 · 정산 전 (토큰 역이동)',
  S3: 'S3 · 정산 후 (가맹점 mKRW 차감)',
  S4: 'S4 · 출금 완료 (처리 불가)',
};

export const FAILURE_GUIDE: Record<string, string> = {
  MERCHANT_REJECTED: '가맹점이 취소를 거절했습니다. 가맹점과 직접 협의해 주세요.',
  MERCHANT_NO_RESPONSE: '가맹점이 기한 내 응답하지 않았습니다. 가맹점과 직접 협의해 주세요.',
  FUNDS_UNAVAILABLE: '가맹점이 이미 출금하여 자동 취소가 불가능합니다. 가맹점과 직접 협의해 주세요.',
  MERCHANT_FUNDS_SHORT: '가맹점 정산 잔액이 부족합니다. 가맹점과 직접 협의해 주세요.',
};

/**
 * 블록 익스플로러 링크.
 *
 * 시연 §15.5 4번("결제가 익스플로러에 보이지 않는다")에서 발표자가 주소를
 * 손으로 복사해 붙여넣지 않도록, 화면에서 바로 열 수 있게 한다.
 */
export function ExplorerLink({
  href,
  children,
}: {
  href?: string | null;
  children: ReactNode;
}) {
  if (!href) return <span className="tiny muted">{children}</span>;
  return (
    <a className="xlink" href={href} target="_blank" rel="noreferrer">
      {children} ↗
    </a>
  );
}

/**
 * 홈 화면 추가 안내.
 *
 * Android/Chrome은 beforeinstallprompt로 네이티브 설치 배너를 띄울 수 있지만,
 * iOS Safari는 해당 이벤트가 없어 '공유 → 홈 화면에 추가'를 직접 안내해야 한다.
 * 이미 홈 화면에서 실행 중(standalone)이면 아무것도 보여주지 않는다.
 */
export function InstallPrompt() {
  const [deferred, setDeferred] = useState<any>(null);
  const [dismissed, setDismissed] = useState(
    () => localStorage.getItem('chak.installDismissed') === '1',
  );

  const standalone =
    typeof window !== 'undefined' &&
    (window.matchMedia('(display-mode: standalone)').matches ||
      (navigator as any).standalone === true);

  const isIos =
    typeof navigator !== 'undefined' && /iphone|ipad|ipod/i.test(navigator.userAgent);

  useEffect(() => {
    const h = (e: Event) => {
      e.preventDefault();
      setDeferred(e);
    };
    window.addEventListener('beforeinstallprompt', h);
    return () => window.removeEventListener('beforeinstallprompt', h);
  }, []);

  if (standalone || dismissed) return null;
  if (!deferred && !isIos) return null;

  const close = () => {
    localStorage.setItem('chak.installDismissed', '1');
    setDismissed(true);
  };

  return (
    <div className="install-bar">
      <div className="small" style={{ flex: 1 }}>
        {isIos ? (
          <>
            <strong>홈 화면에 추가</strong> — 공유 <span aria-hidden>􀈂</span> → “홈 화면에 추가”
          </>
        ) : (
          <strong>앱으로 설치하면 전체화면으로 실행됩니다</strong>
        )}
      </div>
      {deferred && (
        <button
          className="btn sm"
          onClick={async () => {
            deferred.prompt();
            await deferred.userChoice;
            setDeferred(null);
            close();
          }}
        >
          설치
        </button>
      )}
      <button className="btn sec sm" onClick={close}>
        닫기
      </button>
    </div>
  );
}
