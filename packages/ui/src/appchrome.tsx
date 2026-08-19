import { useEffect, type CSSProperties, type ReactNode } from 'react';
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

// ═══ 조회기간 ═══════════════════════════════════════════════════════

/**
 * chak 가맹점 모드는 '오늘·일주일·1개월' 세 칸으로 화면 전체를 자른다
 * (매뉴얼 p.73). 홈의 매출·출금 카드도, 매출내역의 요약도 같은 기간을 본다 —
 * 화면마다 기준이 다르면 두 숫자가 안 맞는 것처럼 읽히기 때문이다.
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

/** 조회기간 → [from, to]. 끝은 언제나 '지금'이다 */
export function periodRange(id: PeriodId, now: Date = new Date()): Range {
  const from = new Date(now);
  if (id === 'today') from.setHours(0, 0, 0, 0);
  else if (id === 'week') from.setDate(from.getDate() - 7);
  else from.setMonth(from.getMonth() - 1);
  return { from, to: now };
}

export const inRange = (d: Date | string | number, r: Range) => +new Date(d) >= +r.from;

/** 2026.08.19 — 매뉴얼의 기간 표기 */
export const ymdDot = (d: Date | string | number) => {
  const t = new Date(d);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}.${p(t.getMonth() + 1)}.${p(t.getDate())}`;
};

/**
 * 조회기간 줄 — 📅 시작 ~ 끝 · [일주일 ⌄]
 *
 * 고르는 칸은 진짜 `<select>`를 투명하게 덮어 둔다. 직접 만든 드롭다운보다
 * 휴대폰에서 낫다 — OS가 주는 휠 피커가 그대로 뜨고 접근성도 공짜다.
 */
export function PeriodBar({
  value,
  onChange,
  bar,
}: {
  value: PeriodId;
  onChange: (v: PeriodId) => void;
  /** 스크롤 밖에 고정할 때 (하위 화면의 탭 아래) — 흰 띠가 붙는다 */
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

// ═══ 요약 카드 · 요약 줄 ════════════════════════════════════════════

/**
 * 가맹점 홈의 큰 카드 — 아이콘·제목·'내역보기 ›' / 큰 금액 / 건수 칩 두 개.
 * (매뉴얼 p.73의 '총 매출 금액'·'총 정산 금액' 카드)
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
  /** 오른쪽 위 링크 문구 — 없으면 그리지 않는다 */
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
 * 요약 한 줄 — 왼쪽 이름(+코드), 오른쪽에 건수와 금액을 두 줄로 세운다.
 * (매뉴얼 p.78의 결제매체별 매출 줄)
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
  /** 목록 맨 위의 기간 총계 — 테두리를 둘러 도드라지게 한다 */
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

// ═══ 바텀 시트 ══════════════════════════════════════════════════════

/**
 * 아래에서 올라오는 시트 — 결제상세(영수증)와 메뉴편집이 쓴다.
 *
 * chak은 상세를 새 화면으로 밀지 않고 시트로 덮는다(매뉴얼 p.79·p.81).
 * 뒤 목록이 그대로 보여서 '어느 줄을 열었는지'를 잃지 않는다.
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
  /** 시트 아래 고정 버튼 줄 */
  foot?: ReactNode;
}) {
  // 데스크톱에서 시연할 때 Esc가 먹지 않으면 시트가 갇힌 것처럼 보인다
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="bsheet" role="dialog" aria-modal="true" aria-label={title}>
      {/* 바깥을 눌러도 닫힌다. 닫는 '버튼'은 X 하나뿐이어야 한다 — 같은 이름의
          버튼이 둘이면 읽어 주는 쪽이 어느 것을 말하는지 알 수 없다 */}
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
