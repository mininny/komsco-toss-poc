import { useEffect, type CSSProperties, type ReactNode } from 'react';
import { Ic, type IconName } from './icons.tsx';

/**
 * Shell of the real chak app.
 *
 * Structure copied from the reference screens (ref-images/) — white brand header,
 * voucher card on a grey body, 8-tile quick menu on a white sheet below, and a
 * 5-slot bottom tab bar with a raised centre button.
 *
 * ── Unpressable buttons
 *
 * The real app has features this PoC does not implement (gifting, cash receipts,
 * partner malls …). Removing them would make the screen differ from the real app,
 * so they keep **their exact place and look and simply do not react** — no dimming,
 * no "coming soon" markers. The goal is a faithful copy of the app, not a status
 * board of what is implemented.
 *
 * Buttons in this file become `disabled` on their own when `onClick` is absent,
 * so screen code gets that state just by not passing a handler.
 */

const off = (fn?: () => void) => ({ onClick: fn, disabled: !fn });

// ═══ Header · nav ═══════════════════════════════════════════════════

/** Brand header on the home tab — chak wordmark plus right-hand icons */
export function AppHeader({ lead, children }: { lead?: ReactNode; children?: ReactNode }) {
  return (
    <header className="chead">
      <span className="chak">
        chak
        <svg viewBox="0 0 9 13">
          <path d="M2 2l5 4.5L2 11" />
        </svg>
      </span>
      {lead}
      <span className="chead-icons">{children}</span>
    </header>
  );
}

/** Header icon button — unpressable without onClick */
export function HeadIcon({
  n,
  label,
  onClick,
  dot,
}: {
  n: IconName;
  label: string;
  onClick?: () => void;
  /** Unread-notification marker */
  dot?: boolean;
}) {
  return (
    <button className={dot ? 'dot' : ''} aria-label={label} title={label} {...off(onClick)}>
      <Ic n={n} className="ic thin" />
    </button>
  );
}

/** Sub-screen nav bar — back · centred title · right icon (home etc.) */
export function NavBar({
  title,
  onBack,
  onHome,
  rightIcon = 'home',
  rightLabel = '홈으로',
  onRight,
}: {
  title: string;
  onBack?: () => void;
  /** Right-hand home button. Not rendered when omitted */
  onHome?: () => void;
  /** A different icon in place of home (e.g. the gear on My Page) */
  rightIcon?: IconName;
  rightLabel?: string;
  /** Icon with no action — the button is drawn but cannot be pressed */
  onRight?: () => void;
}) {
  const hasRight = !!onHome || rightIcon !== 'home' || !!onRight;
  return (
    <div className="navbar">
      {onBack && (
        <button className="nb" onClick={onBack} aria-label="뒤로">
          <Ic n="back" />
        </button>
      )}
      <h3>{title}</h3>
      {hasRight && (
        <button
          className="nb nb-r"
          aria-label={rightIcon === 'home' ? '홈으로' : rightLabel}
          {...off(onHome ?? onRight)}
        >
          <Ic n={rightIcon} className="ic thin" />
        </button>
      )}
    </div>
  );
}

// ═══ Bottom tab bar ═════════════════════════════════════════════════

export interface TabDef {
  id: string;
  label: string;
  icon: IconName;
  /** Raised centre button (QR payment) */
  center?: boolean;
  badge?: number;
}

export function TabBar({
  tabs,
  active,
  onSelect,
}: {
  tabs: TabDef[];
  active: string;
  onSelect: (id: string) => void;
}) {
  return (
    <nav className="tabbar" aria-label="주요 메뉴">
      {tabs.map((t) => (
        <button
          key={t.id}
          className={`tab ${t.center ? 'center' : ''} ${active === t.id ? 'on' : ''}`}
          aria-current={active === t.id ? 'page' : undefined}
          onClick={() => onSelect(t.id)}
        >
          {t.center ? (
            <span className="tab-fab">
              <Ic n={t.icon} className="ic" />
            </span>
          ) : (
            <Ic n={t.icon} className="ic" />
          )}
          <span className="tl">{t.label}</span>
          {t.badge ? <i className="tab-badge">{t.badge}</i> : null}
        </button>
      ))}
    </nav>
  );
}

// ═══ Home ═══════════════════════════════════════════════════════════

/** White sheet under the grey body — home of the quick menu */
export const Sheet = ({ children }: { children: ReactNode }) => (
  <div className="sheet">{children}</div>
);

/** Balance row */
export function BalanceRow({
  label,
  children,
  onClick,
}: {
  label: string;
  children: ReactNode;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <span className="lbl">{label}</span>
      <span className="amt tnum">{children}</span>
      {onClick && <Ic n="chevron" className="ic bal-chev" />}
    </>
  );
  return onClick ? (
    <button className="bal-row" onClick={onClick}>
      {inner}
    </button>
  ) : (
    <div className="bal-row">{inner}</div>
  );
}

/**
 * Voucher card.
 *
 * The real app shows an image supplied by the municipality (성남사랑상품권). This
 * fills that slot with a CSS card of the same ratio and layout — the screen
 * structure matches without copying someone else's municipal artwork.
 */
export function VoucherCard({
  name,
  lead,
  hint,
  badge,
  tone = 'voucher',
  onClick,
}: {
  name: string;
  lead: ReactNode;
  /** Text on the strip at the bottom of the card */
  hint?: ReactNode;
  /** Small pill at the left of the strip */
  badge?: string;
  tone?: 'voucher' | 'merchant';
  onClick?: () => void;
}) {
  const inner = (
    <>
      <div className="vc-body">
        <div className="vc-name">{name}</div>
        <div className="vc-lead">{lead}</div>
      </div>
      <span className="vc-emblem">₩</span>
      {hint && (
        <div className="vc-bar">
          {badge && <span className="vc-pill">{badge}</span>}
          <span className="vc-hint">{hint}</span>
        </div>
      )}
    </>
  );
  return onClick ? (
    <button className={`vcard ${tone}`} onClick={onClick}>
      {inner}
    </button>
  ) : (
    <div className={`vcard ${tone}`}>{inner}</div>
  );
}

/** Thumbnail-size card for lists and headers */
export const VoucherThumb = ({ tone = 'voucher' }: { tone?: 'voucher' | 'merchant' }) => (
  <span className={`vthumb ${tone}`} aria-hidden>
    ₩
  </span>
);

// ═══ Quick menu ═════════════════════════════════════════════════════

export const TileGrid = ({ children }: { children: ReactNode }) => (
  <div className="qgrid">{children}</div>
);

/** One quick-menu tile — unpressable without onClick */
export function Tile({
  icon,
  label,
  badge,
  onClick,
}: {
  icon: IconName;
  label: string;
  badge?: number;
  onClick?: () => void;
}) {
  return (
    <button className="qtile" {...off(onClick)}>
      <Ic n={icon} className="ic qt-ic" />
      <span>{label}</span>
      {badge ? <i className="qt-badge">{badge}</i> : null}
    </button>
  );
}

// ═══ Grouped lists ══════════════════════════════════════════════════

export const MenuGroup = ({ children }: { children: ReactNode }) => (
  <div className="mgroup">{children}</div>
);

/**
 * One list row.
 *
 * Unimplemented features simply get no `onClick` — the look (chevron included)
 * stays identical, only the tap response is gone.
 */
export function MenuRow({
  icon,
  label,
  note,
  noteTone = 'warn',
  onClick,
}: {
  icon?: IconName;
  label: string;
  /** Right-hand sub text (where the real app puts "연결된 카드가 없습니다.") */
  note?: ReactNode;
  noteTone?: 'warn' | 'plain';
  onClick?: () => void;
}) {
  return (
    <button className="mrow" {...off(onClick)}>
      {icon && <Ic n={icon} className="ic mr-ic" />}
      <span className="mr-l">{label}</span>
      {note && <span className={`mr-note ${noteTone}`}>{note}</span>}
      <Ic n="chevron" className="ic sm mr-chev" />
    </button>
  );
}

/** Three-up button row at the bottom of the full menu (logout · notices · support) */
export function TriRow({ items }: { items: { label: string; onClick?: () => void }[] }) {
  return (
    <div className="trirow">
      {items.map((i) => (
        <button key={i.label} {...off(i.onClick)}>
          {i.label}
        </button>
      ))}
    </div>
  );
}

// ═══ Tabs · list helpers ════════════════════════════════════════════

export interface UTabDef {
  id: string;
  label: string;
  /** Unimplemented tab — keeps its slot but cannot be pressed */
  off?: boolean;
}

export function UTabs({
  tabs,
  value,
  onChange,
  fill,
}: {
  tabs: UTabDef[];
  value: string;
  onChange: (id: string) => void;
  /** Split width evenly when there are few tabs */
  fill?: boolean;
}) {
  return (
    <div className={`utabs ${fill ? 'fill' : ''}`} role="tablist">
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={value === t.id}
          className={`utab ${value === t.id ? 'on' : ''}`}
          disabled={t.off}
          onClick={t.off ? undefined : () => onChange(t.id)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

/** Month stepper — the '2026년 8월' row in transaction history */
export function MonthNav({
  value,
  onChange,
  max,
}: {
  /** YYYY-MM */
  value: string;
  onChange: (v: string) => void;
  /** Never advance past this month (default: current month) */
  max?: string;
}) {
  const [y, m] = value.split('-').map(Number) as [number, number];
  const shift = (d: number) => {
    const t = new Date(y, m - 1 + d, 1);
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
  };
  const ceiling = max ?? thisMonth();
  const next = shift(1);
  return (
    <div className="monthnav">
      <button aria-label="이전 달" onClick={() => onChange(shift(-1))}>
        <Ic n="back" className="ic sm" />
      </button>
      <b>
        {y}년 {m}월
      </b>
      <button aria-label="다음 달" {...off(next <= ceiling ? () => onChange(next) : undefined)}>
        <Ic n="chevron" className="ic sm" />
      </button>
    </div>
  );
}

export const thisMonth = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export const monthOf = (d: Date | string | number) => {
  const t = new Date(d);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
};

/** Empty list — big icon plus one line, as in the real app */
export const Empty = ({ icon = 'cardCharge', text }: { icon?: IconName; text: string }) => (
  <div className="empty">
    <Ic n={icon} className="ic" />
    <p>{text}</p>
  </div>
);

/** Alert strip at the top of a screen (where the top-up screen shows account info) */
export function AlertBar({
  tone = 'info',
  icon = 'info',
  children,
  action,
  onAction,
}: {
  tone?: 'info' | 'warn';
  icon?: IconName;
  children: ReactNode;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <div className={`alertbar ${tone}`}>
      <Ic n={icon} className="ic sm" />
      <span className="ab-text">{children}</span>
      {action && (
        <button className="ab-act" {...off(onAction)}>
          {action}
        </button>
      )}
    </div>
  );
}

/** Label–value row (the '당월 충전금액' slot on the top-up screen) */
export const KRow = ({ k, children }: { k: ReactNode; children: ReactNode }) => (
  <div className="krow">
    <span className="k">{k}</span>
    <span className="v tnum">{children}</span>
  </div>
);

/** Note card with a blue heading */
export const NoteCard = ({
  title,
  children,
  tone = 'plain',
}: {
  title: string;
  children: ReactNode;
  tone?: 'plain' | 'grey';
}) => (
  <div className={`notecard ${tone}`}>
    <h5>{title}</h5>
    {children}
  </div>
);

/** Greeting strip on My Page */
export const Hello = ({ name }: { name: string }) => (
  <div className="hello">
    <b>{name}</b> 님, 안녕하십니까.
  </div>
);

/** Grey divider strip — how the real app separates sections */
export const Band = ({ style }: { style?: CSSProperties }) => (
  <div className="band" style={style} />
);

// ═══ Date range ═════════════════════════════════════════════════════

/**
 * chak merchant mode slices every screen by the same three periods — 오늘 ·
 * 일주일 · 1개월 (manual p.73). The home sales/withdrawal cards and the sales
 * summary share one range: differing ranges make the two numbers look wrong.
 */
export type PeriodId = 'today' | 'week' | 'month';

export const PERIODS: { id: PeriodId; label: string }[] = [
  { id: 'today', label: '오늘' },
  { id: 'week', label: '일주일' },
  { id: 'month', label: '1개월' },
];

export interface Range {
  from: Date;
  to: Date;
}

/** Period → [from, to]. The end is always "now" */
export function periodRange(id: PeriodId, now: Date = new Date()): Range {
  const from = new Date(now);
  if (id === 'today') from.setHours(0, 0, 0, 0);
  else if (id === 'week') from.setDate(from.getDate() - 7);
  else from.setMonth(from.getMonth() - 1);
  return { from, to: now };
}

export const inRange = (d: Date | string | number, r: Range) => +new Date(d) >= +r.from;

/** 2026.08.19 — the manual's date format */
export const ymdDot = (d: Date | string | number) => {
  const t = new Date(d);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}.${p(t.getMonth() + 1)}.${p(t.getDate())}`;
};

/**
 * Date-range row — 📅 start ~ end · [일주일 ⌄]
 *
 * The picker is a real `<select>` laid transparently on top. Better than a custom
 * dropdown on a phone: the OS wheel picker appears and accessibility is free.
 */
export function PeriodBar({
  value,
  onChange,
  bar,
}: {
  value: PeriodId;
  onChange: (v: PeriodId) => void;
  /** Pinned outside the scroll area (under a sub-screen's tabs) — adds a white strip */
  bar?: boolean;
}) {
  const { from, to } = periodRange(value);
  return (
    <div className={`daterange ${bar ? 'bar' : ''}`}>
      <Ic n="calendar" className="ic sm" />
      <span className="dr-range tnum">
        {ymdDot(from)} ~ {ymdDot(to)}
      </span>
      <span className="dr-p">
        {PERIODS.find((p) => p.id === value)?.label}
        <Ic n="chevronDown" className="ic sm" />
        <select
          aria-label="조회기간"
          value={value}
          onChange={(e) => onChange(e.target.value as PeriodId)}
        >
          {PERIODS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </span>
    </div>
  );
}

// ═══ Summary cards · summary rows ═══════════════════════════════════

/**
 * Big card on the merchant home — icon, title, '내역보기 ›' / large amount / two
 * count chips. (The '총 매출 금액' and '총 정산 금액' cards, manual p.73)
 */
export function StatCard({
  icon,
  label,
  more,
  onMore,
  amount,
  chips,
}: {
  icon: IconName;
  label: string;
  /** Top-right link text — not rendered when absent */
  more?: string;
  onMore?: () => void;
  amount: ReactNode;
  chips: { label: string; value: ReactNode; tone?: 'pos' | 'neg' }[];
}) {
  return (
    <div className="mcard">
      <div className="mcard__top">
        <Ic n={icon} className="ic mi" />
        <b>{label}</b>
        {more && (
          <button className="more" {...off(onMore)}>
            {more}
            <Ic n="chevron" className="ic sm" />
          </button>
        )}
      </div>
      <div className="mcard__amt tnum">{amount}</div>
      <div className="mcard__chips">
        {chips.map((c) => (
          <span key={c.label} className={`mchip ${c.tone ?? ''}`}>
            <span>{c.label}</span>
            <span>
              <b className="tnum">{c.value}</b> 건
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * Summary row — name (+ code) on the left, count over amount on the right.
 * (The sales-by-payment-method row, manual p.78)
 */
export function SumRow({
  title,
  sub,
  count,
  amount,
  head,
  onClick,
}: {
  title: ReactNode;
  sub?: ReactNode;
  count: ReactNode;
  amount: ReactNode;
  /** Period total at the top of the list — bordered so it stands out */
  head?: boolean;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <span className="sr-l">
        <b>{title}</b>
        {sub && <span>{sub}</span>}
      </span>
      <span className="sr-r tnum">
        <span className="sr-c">{count} 건</span>
        <b>{amount}</b>
      </span>
      {onClick && <Ic n="chevron" className="ic sm sr-chev" />}
    </>
  );
  const cls = `sumrow ${head ? 'head' : ''}`;
  return onClick ? (
    <button className={`${cls} tap`} onClick={onClick}>
      {inner}
    </button>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

// ═══ Bottom sheet ═══════════════════════════════════════════════════

/**
 * Sheet that rises from the bottom — used by payment detail (receipt) and menu
 * editing.
 *
 * chak covers with a sheet instead of pushing a new screen (manual p.79, p.81):
 * the list stays visible behind it, so you never lose which row you opened.
 */
export function BottomSheet({
  title,
  onClose,
  children,
  foot,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Fixed button row at the bottom of the sheet */
  foot?: ReactNode;
}) {
  // In a desktop demo, a sheet that ignores Esc feels stuck
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="bsheet" role="dialog" aria-modal="true" aria-label={title}>
      {/* Tapping outside also closes. The only close *button* is the X — two
          buttons with the same name leave a screen reader unable to tell them apart */}
      <div className="bs-scrim" aria-hidden="true" onClick={onClose} />
      <div className="bs-panel">
        <div className="bs-head">
          <h3>{title}</h3>
          <button className="bs-x" aria-label="닫기" onClick={onClose}>
            <Ic n="close" className="ic sm" />
          </button>
        </div>
        <div className="bs-body">{children}</div>
        {foot && <div className="bs-foot">{foot}</div>}
      </div>
    </div>
  );
}
