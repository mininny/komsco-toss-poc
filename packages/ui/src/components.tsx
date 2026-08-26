import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import QRCode from 'qrcode';
import { Ic, type IconName } from './icons.tsx';
import type { Toast } from './hooks.ts';

export const won = (v: string | number | bigint | null | undefined) =>
  v === null || v === undefined ? '-' : `${BigInt(v).toLocaleString('ko-KR')}원`;

export const num = (v: string | number | bigint | null | undefined) =>
  v === null || v === undefined ? '-' : BigInt(v).toLocaleString('ko-KR');

export const shortAddr = (a?: string | null) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '-');

/** Large amount — big number, small 원 (mockup .bl-amt / .mcard__amt) */
export function Won({ v }: { v: string | number | bigint | null | undefined }) {
  return (
    <>
      {num(v)}
      <small>원</small>
    </>
  );
}

export const hhmm = (d: Date | string | number) =>
  new Date(d).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });

export const ymd = (d: Date | string | number) =>
  new Date(d).toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' });

/** Short timestamp for list rows — on month-filtered screens the year is dead space */
export const mdhm = (d: Date | string | number) => {
  const t = new Date(d);
  return `${t.getMonth() + 1}.${t.getDate()} ${hhmm(t)}`;
};

export interface NavItem {
  id: string;
  label: string;
  badge?: number;
  icon?: IconName;
}

// ═══ Shell ══════════════════════════════════════════════════════════
//
// The shell only bounds the size of the product surface. Device/browser mockups
// and role-switching chrome are not rendered, so each screen reads as its own app.

/** User and merchant app shell — product screen up to 390×780 */
export function PhoneShell({
  toasts,
  onDismissToast,
  children,
}: {
  toasts?: Toast[];
  /** Manual toast dismissal — pass useToasts()'s dismiss straight through */
  onDismissToast?: (id: number) => void;
  children: ReactNode;
}) {
  return (
    <div className="app-shell app-shell--phone">
      <main className="phone-viewport">
        {toasts && <Toasts toasts={toasts} onDismiss={onDismissToast} />}
        {children}
      </main>
    </div>
  );
}

/** Admin console shell — product screen up to 1200px plus in-product nav */
export function ConsoleShell({
  nav,
  active,
  onNav,
  onExit,
  onLeave,
  toasts,
  onDismissToast,
  children,
}: {
  nav: NavItem[];
  active: string;
  onNav: (id: string) => void;
  /** Persona logout — stays inside the console */
  onExit?: () => void;
  /** Leave the console for the role picker. Omitted on pinned-origin deploys */
  onLeave?: () => void;
  toasts?: Toast[];
  onDismissToast?: (id: number) => void;
  children: ReactNode;
}) {
  const items = nav.map((n) => (
    <button key={n.id} aria-selected={active === n.id} onClick={() => onNav(n.id)}>
      {n.icon && <Ic n={n.icon} className="ic sm" />}
      {n.label}
      {n.badge ? <span className="cbadge-n">{n.badge}</span> : null}
    </button>
  ));
  const exitButton = () => (
    <>
      {onLeave && (
        <button className="console-exit leave" onClick={onLeave}>
          <Ic n="back" className="ic sm" />앱 선택으로
        </button>
      )}
      {onExit && (
        <button className="console-exit" onClick={onExit}>
          <Ic n="logout" className="ic sm" />
          로그아웃
        </button>
      )}
    </>
  );

  return (
    <div className="app-shell app-shell--console">
      <main className="console-viewport">
        <div className="console-app">
          <aside className="console-side">
            <div className="cbrand">
              <div>
                <b>운영 콘솔</b>
                <span>지자체 중앙원장</span>
              </div>
            </div>
            <nav className="cnav">{items}</nav>
            {exitButton()}
          </aside>
          <div style={{ minWidth: 0 }}>
            <nav className="cnav cnav--top">
              {items}
              {exitButton()}
            </nav>
            <div className="console-main">{children}</div>
          </div>
          {toasts && <Toasts toasts={toasts} onDismiss={onDismissToast} />}
        </div>
      </main>
    </div>
  );
}

/** One screen — swapped inside the phone viewport */
export function Screen({ children }: { children: ReactNode }) {
  return <section className="screen">{children}</section>;
}

export const Scroll = ({
  children,
  grow,
  flush,
  white,
}: {
  children: ReactNode;
  /** Screens that use all remaining height, like the scanner */
  grow?: boolean;
  /** Screen code sets its own side padding (full-width elements like the home sheet) */
  flush?: boolean;
  /** White instead of grey — for screens that are one full sheet (top-up, history) */
  white?: boolean;
}) => (
  <div
    className={`screen__scroll ${grow ? 'grow' : ''} ${flush ? 'flush' : ''} ${white ? 'white' : ''}`}
  >
    {children}
  </div>
);

export const Foot = ({ children }: { children: ReactNode }) => (
  <div className="screen__foot">{children}</div>
);

// ═══ Product components ═════════════════════════════════════════════

export function FieldCard({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div className="fieldcard" style={style}>
      {children}
    </div>
  );
}

export function FRow({
  k,
  children,
  mono,
  sub,
  /** Value on its own line below the label — for one that cannot share a row
      with it and still be read, such as a full 42-character address */
  stack,
}: {
  k: string;
  children: ReactNode;
  mono?: boolean;
  sub?: boolean;
  stack?: boolean;
}) {
  return (
    <div className={`frow ${stack ? 'frow--stack' : ''}`}>
      <span className="fk">{k}</span>
      <span className={`fv ${mono ? 'mono' : ''} ${sub ? 'sub' : ''}`}>{children}</span>
    </div>
  );
}

export function Banner({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'warn' | 'bad';
  children: ReactNode;
}) {
  return (
    <div className={`banner ${tone}`}>
      <Ic n={tone === 'info' ? 'info' : 'warn'} className="ic sm" />
      <p>{children}</p>
    </div>
  );
}

export function Chips({
  options,
  value,
  onChange,
}: {
  options: string[];
  value: string | null;
  onChange: (v: string) => void;
}) {
  return (
    <div className="chips">
      {options.map((o) => (
        <button key={o} className={`chip ${value === o ? 'on' : ''}`} onClick={() => onChange(o)}>
          {o}
        </button>
      ))}
    </div>
  );
}

export interface Step {
  label: string;
  sub?: ReactNode;
  state: 'done' | 'cur' | 'pend' | 'bad';
}

export function Timeline({ steps }: { steps: Step[] }) {
  return (
    <div className="tline">
      {steps.map((s, i) => (
        <div key={i} className={`tstep ${s.state}`}>
          <div className="tdot">
            <i />
            <div className="tbar" />
          </div>
          <div className="tmain">
            <b>{s.label}</b>
            {s.sub && <span>{s.sub}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}

export function Success({
  tone = 'ok',
  title,
  amount,
  note,
  children,
}: {
  tone?: 'ok' | 'wait' | 'bad';
  title: string;
  amount?: string | number | bigint | null;
  note?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="success">
      {tone === 'wait' ? (
        <svg className="checkwrap wait" viewBox="0 0 92 92">
          <circle cx="46" cy="46" r="42" />
          <path d="M46 25v22l14 9" />
        </svg>
      ) : tone === 'bad' ? (
        <svg className="checkwrap bad" viewBox="0 0 92 92">
          <circle cx="46" cy="46" r="42" />
          <path d="M32 32l28 28M60 32 32 60" />
        </svg>
      ) : (
        <svg className="checkwrap" viewBox="0 0 92 92">
          <circle cx="46" cy="46" r="42" />
          <path d="M28 47l12 12 24-26" />
        </svg>
      )}
      <h3>{title}</h3>
      {amount !== undefined && amount !== null && (
        <div className="big tnum">
          <Won v={amount} />
        </div>
      )}
      {note && <p>{note}</p>}
      {children && <div className="receipt">{children}</div>}
    </div>
  );
}

export function RR({
  k,
  children,
  total,
  em,
}: {
  k: string;
  children: ReactNode;
  total?: boolean;
  em?: boolean;
}) {
  return (
    <div className={`rr ${total ? 'total' : ''}`}>
      <span>{k}</span>
      <b className={em ? 'em' : ''}>{children}</b>
    </div>
  );
}

/** One list row (mockup .li) */
export function Li({
  icon,
  title,
  sub,
  amount,
  tone,
  tag,
  onClick,
}: {
  icon: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  amount?: ReactNode;
  tone?: 'pos';
  tag?: ReactNode;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <span className="li__ico">{icon}</span>
      <span className="li__main">
        <b>
          {/* Truncate the title only, never the status tag — pushing the tag down makes the row three lines */}
          <span className="li__t">{title}</span>
          {tag}
        </b>
        {sub && <span>{sub}</span>}
      </span>
      {amount !== undefined && <span className={`li__amt tnum ${tone ?? ''}`}>{amount}</span>}
      {onClick && <Ic n="chevron" className="ic sm li__chev" />}
    </>
  );
  return onClick ? (
    <button className="li tap" onClick={onClick}>
      {inner}
    </button>
  ) : (
    <div className="li">{inner}</div>
  );
}

// ═══ Console components ═════════════════════════════════════════════

export function Panel({
  title,
  right,
  note,
  flush,
  children,
}: {
  title?: string;
  right?: ReactNode;
  note?: ReactNode;
  flush?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`panel ${flush ? 'flush' : ''}`}>
      {title && (
        <div
          className="panel__head"
          style={flush ? { padding: '18px 20px 0', marginBottom: 12 } : undefined}
        >
          <h4>{title}</h4>
          {right && <div className="right">{right}</div>}
        </div>
      )}
      {note && (
        <div className="panel__note" style={flush ? { padding: '0 20px' } : undefined}>
          {note}
        </div>
      )}
      {children}
    </div>
  );
}

export function Stat({
  label,
  value,
  sub,
  tone,
  subTone,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  /** Colours the value itself — only when the value is the alarm, e.g. budget exhausted */
  tone?: 'good' | 'bad' | string;
  /** Colours the sub text only — side information such as hitting a target */
  subTone?: 'good';
}) {
  return (
    <div className="stat">
      <div className="k">{label}</div>
      <div
        className={`v tnum ${tone === 'good' || tone === 'ok' ? 'good' : tone === 'bad' || tone === 'err' ? 'bad' : ''}`}
      >
        {value}
      </div>
      {sub && <div className={`d ${subTone ?? ''}`}>{sub}</div>}
    </div>
  );
}

export function Pill({
  tone,
  children,
}: {
  tone: 'on' | 'off' | 'warn' | 'info';
  children: ReactNode;
}) {
  return <span className={`pill ${tone}`}>{children}</span>;
}

// ═══ Shared ═════════════════════════════════════════════════════════

/**
 * Toast strip.
 *
 * Toasts fade out on their own, but until then they cover the top of the screen
 * — on the payment screen that can hide the amount. So a tap anywhere, or on the
 * × at the right, closes one immediately.
 */
export function Toasts({
  toasts,
  onDismiss,
}: {
  toasts: Toast[];
  onDismiss?: (id: number) => void;
}) {
  return (
    <div className="toast-wrap" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`toast ${t.tone ?? 'ok'}`}
          onClick={onDismiss && (() => onDismiss(t.id))}
        >
          <div className="ti">
            <Ic
              n={t.tone === 'err' ? 'close' : t.tone === 'warn' ? 'clock' : 'check'}
              className="ic"
            />
          </div>
          <div style={{ minWidth: 0 }}>
            <b>{t.text}</b>
            {t.sub && <span>{t.sub}</span>}
          </div>
          {onDismiss && (
            <button
              className="tx"
              aria-label="알림 닫기"
              onClick={(e) => {
                e.stopPropagation();
                onDismiss(t.id);
              }}
            >
              <Ic n="close" className="ic sm" />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export function Qr({ value, size = 210 }: { value: string; size?: number }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    QRCode.toDataURL(value, { width: size, margin: 1 })
      .then(setSrc)
      .catch(() => setSrc(''));
  }, [value, size]);
  if (!src) return <div className="muted small">QR 생성 중…</div>;
  return (
    <div className="qr">
      <img
        src={src}
        width={size}
        height={size}
        alt="QR"
        style={{ display: 'block', width: '100%', height: 'auto' }}
      />
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  pending_approval: '가맹점 승인 대기',
  awaiting_funds: '가맹점 잔액 부족 · 대기',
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

export const statusTone = (s: string): 'ok' | 'no' | 'wait' | 'done' =>
  s === 'completed'
    ? 'done'
    : ['failed', 'rejected', 'expired'].includes(s)
      ? 'no'
      : ['pending_approval', 'awaiting_funds'].includes(s)
        ? 'wait'
        : 'ok';

export function StatusBadge({ status }: { status: string }) {
  return <span className={`stag ${statusTone(status)}`}>{statusLabel(status)}</span>;
}

export const FAILURE_GUIDE: Record<string, string> = {
  MERCHANT_REJECTED: '가맹점이 취소를 거절했습니다. 가맹점과 직접 협의해 주십시오.',
  MERCHANT_NO_RESPONSE: '가맹점이 기한 내 응답하지 않았습니다. 가맹점과 직접 협의해 주십시오.',
  FUNDS_UNAVAILABLE:
    '가맹점이 이미 출금하여 자동 취소가 불가능합니다. 가맹점과 직접 협의해 주십시오.',
  MERCHANT_FUNDS_SHORT: '가맹점 정산 잔액이 부족합니다. 가맹점과 직접 협의해 주십시오.',
};

/**
 * Block explorer link.
 *
 * Opens straight from the screen so the presenter never hand-copies an address
 * during demo §15.5 item 4 ("결제가 익스플로러에 보이지 않는다").
 */
export function ExplorerLink({ href, children }: { href?: string | null; children: ReactNode }) {
  if (!href) return <span className="mono">{children}</span>;
  return (
    <a className="xlink mono" href={href} target="_blank" rel="noreferrer">
      {children} ↗
    </a>
  );
}

/**
 * Add-to-home-screen prompt.
 *
 * Android/Chrome can show a native install banner via beforeinstallprompt; iOS
 * Safari has no such event, so the Share → Add to Home Screen steps are spelled
 * out instead. Renders nothing when already running standalone.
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

  const isIos = typeof navigator !== 'undefined' && /iphone|ipad|ipod/i.test(navigator.userAgent);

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
      <div style={{ flex: 1 }}>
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
          className="mini-btn primary"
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
      <button className="mini-btn" onClick={close}>
        닫기
      </button>
    </div>
  );
}
