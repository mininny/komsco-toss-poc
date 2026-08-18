import type { CSSProperties, ReactNode } from 'react';
import { Ic, type IconName } from './icons.tsx';

/**
 * 실제 chak 앱의 셸.
 *
 * 참조 화면(ref-images/)의 구조를 그대로 옮겼다 — 흰 브랜드 헤더, 회색 본문 위의
 * 상품권 카드, 그 아래 흰 시트에 놓인 8칸 퀵메뉴, 가운데가 솟은 5칸 하단 탭바.
 *
 * ── 누를 수 없는 버튼
 *
 * 이 PoC가 구현하지 않는 기능(선물하기·현금영수증·제휴몰 …)도 실제 앱에는 있다.
 * 화면에서 지우면 실제 앱과 달라 보이므로 **자리도 모양도 그대로 두고 반응만
 * 하지 않게** 한다 — 흐리게 칠하거나 '준비 중' 같은 표시를 붙이지 않는다.
 * 실제 앱을 그대로 옮긴 화면이 목적이지, 구현 범위를 화면에 적는 것이 목적이
 * 아니기 때문이다.
 *
 * 이 파일의 버튼들은 `onClick`이 없으면 스스로 `disabled`가 되므로, 화면 코드에서
 * 핸들러를 붙이지 않는 것만으로 그 상태가 된다.
 */

const off = (fn?: () => void) => ({ onClick: fn, disabled: !fn });

// ═══ 헤더 · 내비 ════════════════════════════════════════════════════

/** 홈 탭의 브랜드 헤더 — chak 워드마크 + 오른쪽 아이콘 */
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

/** 헤더 아이콘 버튼 — onClick이 없으면 눌리지 않는다 */
export function HeadIcon({
  n,
  label,
  onClick,
  dot,
}: {
  n: IconName;
  label: string;
  onClick?: () => void;
  /** 읽지 않은 알림 표시 */
  dot?: boolean;
}) {
  return (
    <button className={dot ? 'dot' : ''} aria-label={label} title={label} {...off(onClick)}>
      <Ic n={n} className="ic thin" />
    </button>
  );
}

/** 하위 화면의 내비바 — 뒤로 · 가운데 제목 · 오른쪽 아이콘(홈 등) */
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
  /** 오른쪽 홈 버튼. 넘기지 않으면 그리지 않는다 */
  onHome?: () => void;
  /** 홈 대신 다른 아이콘을 둘 때 (마이페이지의 톱니바퀴 등) */
  rightIcon?: IconName;
  rightLabel?: string;
  /** 아이콘만 두고 동작은 없을 때 — 버튼은 그리되 누를 수 없다 */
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

// ═══ 하단 탭바 ══════════════════════════════════════════════════════

export interface TabDef {
  id: string;
  label: string;
  icon: IconName;
  /** 가운데 솟은 버튼 (QR 결제) */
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

// ═══ 홈 ════════════════════════════════════════════════════════════

/** 회색 본문 아래에 깔리는 흰 시트 — 퀵메뉴가 사는 곳 */
export const Sheet = ({ children }: { children: ReactNode }) => (
  <div className="sheet">{children}</div>
);

/** 보유금액 줄 */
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
 * 상품권 카드.
 *
 * 실제 앱은 지자체가 준 이미지(성남사랑상품권)를 띄운다. 여기서는 그 자리를
 * 같은 비율·같은 배치의 CSS 카드로 채운다 — 남의 지자체 아트워크를 복제하지
 * 않으면서 화면 구조는 같게 남는다.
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
  /** 카드 아래 띠에 적히는 안내 */
  hint?: ReactNode;
  /** 띠 왼쪽의 작은 알약 */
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

/** 목록·헤더에 들어가는 손톱 크기 카드 */
export const VoucherThumb = ({ tone = 'voucher' }: { tone?: 'voucher' | 'merchant' }) => (
  <span className={`vthumb ${tone}`} aria-hidden>
    ₩
  </span>
);

// ═══ 퀵메뉴 ═════════════════════════════════════════════════════════

export const TileGrid = ({ children }: { children: ReactNode }) => (
  <div className="qgrid">{children}</div>
);

/** 퀵메뉴 한 칸 — onClick이 없으면 흐리게 그려지고 눌리지 않는다 */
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

// ═══ 묶음 목록 ══════════════════════════════════════════════════════

export const MenuGroup = ({ children }: { children: ReactNode }) => (
  <div className="mgroup">{children}</div>
);

/**
 * 목록 한 줄.
 *
 * 구현하지 않은 기능은 `onClick`을 주지 않는다 — 생김새(셰브런까지)는 그대로고
 * 누르는 반응만 없다.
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
  /** 오른쪽 보조 문구 (실제 앱의 "연결된 카드가 없습니다." 자리) */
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

/** 전체메뉴 맨 아래의 3칸 버튼 줄 (로그아웃 · 공지사항 · 고객센터) */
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

// ═══ 탭 · 목록 보조 ═════════════════════════════════════════════════

export interface UTabDef {
  id: string;
  label: string;
  /** 구현하지 않은 탭 — 자리는 남기고 누를 수 없게 둔다 */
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
  /** 탭이 적을 때 폭을 고르게 나눈다 */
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

/** 월 이동 — 이용내역의 '2026년 8월' 줄 */
export function MonthNav({
  value,
  onChange,
  max,
}: {
  /** YYYY-MM */
  value: string;
  onChange: (v: string) => void;
  /** 이 달 뒤로는 가지 않는다 (기본: 이번 달) */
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

/** 비어 있는 목록 — 실제 앱과 같은 큰 아이콘 + 한 줄 */
export const Empty = ({ icon = 'cardCharge', text }: { icon?: IconName; text: string }) => (
  <div className="empty">
    <Ic n={icon} className="ic" />
    <p>{text}</p>
  </div>
);

/** 화면 맨 위의 안내 띠 (충전 화면의 계좌 안내 자리) */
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

/** 라벨 – 값 한 줄 (충전 화면의 '당월 충전금액' 자리) */
export const KRow = ({ k, children }: { k: ReactNode; children: ReactNode }) => (
  <div className="krow">
    <span className="k">{k}</span>
    <span className="v tnum">{children}</span>
  </div>
);

/** 파란 제목이 붙은 안내 카드 */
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

/** 마이페이지 인사 띠 */
export const Hello = ({ name }: { name: string }) => (
  <div className="hello">
    <b>{name}</b> 님, 안녕하십니까.
  </div>
);

/** 회색 구분 띠 — 실제 앱이 섹션을 나누는 방식 */
export const Band = ({ style }: { style?: CSSProperties }) => <div className="band" style={style} />;
