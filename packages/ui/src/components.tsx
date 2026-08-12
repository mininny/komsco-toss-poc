import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import QRCode from 'qrcode';
import {
  createPersona, listPersonas, login, provisioningStatus,
  type Persona, type Provisioning as ProvisioningState,
} from './api.ts';
import { Ic, type IconName } from './icons.tsx';
import { useNow, type Toast } from './hooks.ts';

export const won = (v: string | number | bigint | null | undefined) =>
  v === null || v === undefined ? '-' : `${BigInt(v).toLocaleString('ko-KR')}원`;

export const num = (v: string | number | bigint | null | undefined) =>
  v === null || v === undefined ? '-' : BigInt(v).toLocaleString('ko-KR');

export const shortAddr = (a?: string | null) =>
  a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '-';

/** 큰 금액 표기 — 숫자는 크게, '원'은 작게 (시안의 .bl-amt / .mcard__amt) */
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

export interface NavItem {
  id: string;
  label: string;
  badge?: number;
  icon?: IconName;
}

// ═══ 셸 ════════════════════════════════════════════════════════════
//
// 시안의 2단 구조를 그대로 쓴다: 바깥은 시연용 페이지 크롬(브랜드 + 역할
// 전환), 안쪽은 제품 표면(폰 화면 / 콘솔 화면).
//
// 프레임은 CSS가 900px 미만에서 스스로 벗는다(styles.css). 데스크톱 시연에서는
// 시안과 같은 기기 목업으로, 실제 휴대폰에서는 전체화면 앱으로 보인다.

function TopBar({
  mark,
  title,
  sub,
  right,
}: {
  mark: string;
  title: string;
  sub?: ReactNode;
  right?: ReactNode;
}) {
  return (
    <div className="topbar">
      <div className="brand">
        <div className="brand__mark">{mark}</div>
        <div className="brand__text" style={{ minWidth: 0 }}>
          <div className="brand__name">{title}</div>
          {sub && <div className="brand__sub">{sub}</div>}
        </div>
      </div>
      {right}
    </div>
  );
}

/** 사용자·가맹점 앱 셸 — 상단 바 + 기기 프레임 */
export function PhoneShell({
  title,
  sub,
  right,
  toasts,
  children,
}: {
  title: string;
  sub?: ReactNode;
  right?: ReactNode;
  toasts?: Toast[];
  children: ReactNode;
}) {
  const now = useNow(30_000);
  return (
    <div className="site">
      <TopBar mark="지" title={title} sub={sub} right={right} />
      <div className="stage">
        <div className="device">
          <div className="phone">
            <div className="phone__screen">
              <div className="phone__notch" />
              <div className="statusbar">
                <span>{hhmm(now)}</span>
                <span className="dots">
                  <b />
                  <b />
                  <b /> 5G
                </span>
              </div>
              {toasts && <Toasts toasts={toasts} />}
              {children}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 운영자 콘솔 셸 — 상단 바 + 브라우저 프레임 + 사이드 내비 */
export function ConsoleShell({
  nav,
  active,
  onNav,
  right,
  toasts,
  children,
}: {
  nav: NavItem[];
  active: string;
  onNav: (id: string) => void;
  right?: ReactNode;
  toasts?: Toast[];
  children: ReactNode;
}) {
  const items = nav.map((n) => (
    <button key={n.id} aria-selected={active === n.id} onClick={() => onNav(n.id)}>
      {n.icon && <Ic n={n.icon} className="ic sm" />}
      {n.label}
      {n.badge ? <span className="cbadge-n">{n.badge}</span> : null}
    </button>
  ));

  return (
    <div className="site">
      <TopBar mark="지" title="지역화폐 디지털화 PoC" sub="운영자 콘솔" right={right} />
      <div className="stage">
        <div className="wrap">
          <div className="browser">
            <div className="browser__bar">
              <div className="browser__dots">
                <b style={{ background: '#ff5f57' }} />
                <b style={{ background: '#febc2e' }} />
                <b style={{ background: '#28c840' }} />
              </div>
              <div className="browser__url">
                <Ic n="lock" className="ic sm" style={{ width: 13, height: 13 }} />
                console.local / ledger
              </div>
            </div>
            <div className="console-app">
              <aside className="console-side">
                <div className="cbrand">
                  <div className="brand__mark" style={{ width: 28, height: 28, fontSize: 13 }}>
                    지
                  </div>
                  <div>
                    <b>운영 콘솔</b>
                    <span>지자체 중앙원장</span>
                  </div>
                </div>
                <nav className="cnav">{items}</nav>
              </aside>
              <div style={{ minWidth: 0 }}>
                <nav className="cnav cnav--top">{items}</nav>
                <main className="console-main">{children}</main>
              </div>
              {toasts && <Toasts toasts={toasts} />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 화면 하나 — 폰 프레임 안에서 전환된다 */
export function Screen({ children }: { children: ReactNode }) {
  return <section className="screen">{children}</section>;
}

export function AppBar({
  title,
  onBack,
  onClose,
  center,
  right,
}: {
  title: string;
  onBack?: () => void;
  onClose?: () => void;
  center?: boolean;
  right?: ReactNode;
}) {
  return (
    <div className="appbar">
      {onBack && (
        <button className="back" onClick={onBack} aria-label="뒤로">
          <Ic n="back" />
        </button>
      )}
      <h3 className={center ? 'center' : ''}>{title}</h3>
      {right}
      {onClose && (
        <button className="x" onClick={onClose} aria-label="닫기">
          <Ic n="close" />
        </button>
      )}
    </div>
  );
}

export const Scroll = ({ children, grow }: { children: ReactNode; grow?: boolean }) => (
  <div className={`screen__scroll ${grow ? 'grow' : ''}`}>{children}</div>
);

export const Foot = ({ children }: { children: ReactNode }) => (
  <div className="screen__foot">{children}</div>
);

// ═══ 제품 컴포넌트 ══════════════════════════════════════════════════

export function FieldCard({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div className="fieldcard" style={style}>
      {children}
    </div>
  );
}

export function FRow({ k, children, mono, sub }: { k: string; children: ReactNode; mono?: boolean; sub?: boolean }) {
  return (
    <div className="frow">
      <span className="fk">{k}</span>
      <span className={`fv ${mono ? 'mono' : ''} ${sub ? 'sub' : ''}`}>{children}</span>
    </div>
  );
}

export function Banner({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'bad'; children: ReactNode }) {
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

/** 숫자 키패드 — 금액 입력 화면 (시안 .keypad) */
export function Keypad({ onKey }: { onKey: (k: string) => void }) {
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '←'];
  return (
    <div className="keypad">
      {keys.map((k) => (
        <button key={k} className="key" onClick={() => onKey(k)}>
          {k}
        </button>
      ))}
    </div>
  );
}

/** 키패드 입력을 금액 문자열에 적용한다 */
export function applyKey(cur: string, k: string, max = 12): string {
  if (k === '←') return cur.slice(0, -1);
  const next = (cur === '0' ? '' : cur) + k;
  return next.replace(/^0+(?=\d)/, '').slice(0, max);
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

export function RR({ k, children, total, em }: { k: string; children: ReactNode; total?: boolean; em?: boolean }) {
  return (
    <div className={`rr ${total ? 'total' : ''}`}>
      <span>{k}</span>
      <b className={em ? 'em' : ''}>{children}</b>
    </div>
  );
}

/** 리스트 한 줄 (시안 .li) */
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
          {title}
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

// ═══ 콘솔 컴포넌트 ══════════════════════════════════════════════════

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
        <div className="panel__head" style={flush ? { padding: '18px 20px 0', marginBottom: 12 } : undefined}>
          <h4>{title}</h4>
          {right && <div className="right">{right}</div>}
        </div>
      )}
      {note && <div className="panel__note" style={flush ? { padding: '0 20px' } : undefined}>{note}</div>}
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
  /** 값 자체를 물들인다 — 예산 소진처럼 값이 곧 경보일 때만 쓴다 */
  tone?: 'good' | 'bad' | string;
  /** 보조 문구만 물들인다 — 목표 달성 같은 부가 정보 */
  subTone?: 'good';
}) {
  return (
    <div className="stat">
      <div className="k">{label}</div>
      <div className={`v tnum ${tone === 'good' || tone === 'ok' ? 'good' : tone === 'bad' || tone === 'err' ? 'bad' : ''}`}>
        {value}
      </div>
      {sub && <div className={`d ${subTone ?? ''}`}>{sub}</div>}
    </div>
  );
}

export function Pill({ tone, children }: { tone: 'on' | 'off' | 'warn' | 'info'; children: ReactNode }) {
  return <span className={`pill ${tone}`}>{children}</span>;
}

// ═══ 공통 ═══════════════════════════════════════════════════════════

export function Toasts({ toasts }: { toasts: Toast[] }) {
  return (
    <div className="toast-wrap">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.tone ?? 'ok'}`}>
          <div className="ti">
            <Ic n={t.tone === 'err' ? 'close' : t.tone === 'warn' ? 'clock' : 'check'} className="ic" />
          </div>
          <div style={{ minWidth: 0 }}>
            <b>{t.text}</b>
            {t.sub && <span>{t.sub}</span>}
          </div>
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
    <div className="qr">
      <img src={src} width={size} height={size} alt="QR" style={{ display: 'block', width: '100%', height: 'auto' }} />
    </div>
  );
}

/** 가맹점 업종 — MerchantRegistry에 그대로 기록되는 코드 (spec §4.4) */
const BIZ_CODES: [number, string][] = [
  [5100, '슈퍼마켓'],
  [5200, '정육점'],
  [7200, '미용실'],
  [5910, '약국'],
  [0, '기타'],
];

/**
 * 로그인 — 미리 만들어 둔 페르소나를 고르거나, 새 계정을 즉석에서 만든다.
 *
 * '새로 만들기'는 지갑 파생부터 명부 등록·permit까지 실제로 수행한다. 온체인
 * 트랜잭션이 3~5건이라 몇 초 걸리므로 진행 단계를 그대로 보여 준다 — 시연에서
 * "계정 하나가 만들어지는 데 무엇이 필요한가"를 설명하는 화면이기도 하다.
 */
export function PersonaPicker({
  role,
  onPicked,
  title,
  lead,
}: {
  role: 'user' | 'merchant' | 'admin';
  onPicked: (p: Persona) => void;
  title: string;
  lead?: string;
}) {
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    listPersonas()
      .then((all) => setPersonas(all.filter((p) => p.role === role)))
      .catch((e) => setErr(e.message));
  }, [role]);

  if (creating && role !== 'admin') {
    return <CreatePersona role={role} onCancel={() => setCreating(false)} onDone={onPicked} />;
  }

  return (
    <div className="login">
      <h2>{title}</h2>
      <p className="lead">{lead ?? '데모 페르소나를 선택하세요'}</p>
      {err && <div className="banner bad mb">{err}</div>}
      <div className="list">
        {personas.map((p) => (
          <Li
            key={p.id}
            icon={<Ic n={role === 'merchant' ? 'store' : role === 'admin' ? 'shield' : 'user'} className="ic" />}
            title={p.name}
            sub={<span className="mono">{shortAddr(p.gov)}</span>}
            amount={busy === p.id ? <span className="spin dark" /> : undefined}
            onClick={async () => {
              setBusy(p.id);
              try {
                await login(p.slug);
                onPicked(p);
              } catch (e: any) {
                setErr(e.message);
              } finally {
                setBusy('');
              }
            }}
          />
        ))}
        {!personas.length && !err && <div className="li__empty">불러오는 중…</div>}
      </div>

      {role !== 'admin' && (
        <>
          <div className="sec-row" style={{ marginTop: 18 }}>
            <b>처음이신가요?</b>
          </div>
          <div className="list">
            <Li
              icon={<Ic n="plus" className="ic" />}
              title={role === 'merchant' ? '새 가맹점 만들기' : '새 계정 만들기'}
              sub="지갑 생성부터 실명확인까지 바로 처리됩니다"
              onClick={() => setCreating(true)}
            />
          </div>
        </>
      )}
    </div>
  );
}

function CreatePersona({
  role,
  onCancel,
  onDone,
}: {
  role: 'user' | 'merchant';
  onCancel: () => void;
  onDone: (p: Persona) => void;
}) {
  const [name, setName] = useState('');
  const [biz, setBiz] = useState<number>(5100);
  const [job, setJob] = useState<ProvisioningState | null>(null);
  const [persona, setPersona] = useState<Persona | null>(null);
  const [err, setErr] = useState('');

  // 생성 후에는 완료될 때까지 진행 상황을 따라간다. 준비가 끝나기 전에 앱으로
  // 들여보내면 첫 충전이 permit 없이 실패한다.
  useEffect(() => {
    if (!persona || job?.status === 'completed') return;
    const t = setInterval(async () => {
      try {
        const s = await provisioningStatus(persona.id);
        setJob(s);
        if (s.status === 'completed') {
          clearInterval(t);
          onDone(persona);
        }
      } catch {
        /* 폴링 실패는 다음 주기에 다시 시도한다 */
      }
    }, 800);
    return () => clearInterval(t);
  }, [persona, job?.status, onDone]);

  const submit = async () => {
    setErr('');
    try {
      const r = await createPersona({
        role,
        name: name.trim(),
        ...(role === 'merchant' ? { businessCode: biz } : {}),
      });
      setPersona(r.persona);
      setJob(r.provisioning);
    } catch (e: any) {
      setErr(e.message);
    }
  };

  if (persona && job) {
    const steps: Step[] = job.steps.map((s, i) => ({
      label: s.label,
      sub: i < job.done ? '완료' : s.key === job.step ? '진행 중…' : undefined,
      state: job.status === 'failed' && s.key === job.step ? 'bad' : i < job.done ? 'done' : s.key === job.step ? 'cur' : 'pend',
    }));
    return (
      <div className="login">
        <h2>{name} 계정을 만드는 중</h2>
        <p className="lead">지갑·명부·승인까지 온체인으로 처리합니다</p>
        <Timeline steps={steps} />
        {job.status === 'failed' ? (
          <Banner tone="bad">
            {job.error ?? '준비 중 문제가 발생했습니다'} — 잠시 후 자동으로 재시도합니다.
          </Banner>
        ) : (
          <div className="cnote center">
            {job.done} / {job.total} 단계 · 온체인 확정까지 몇 초 걸립니다
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="login">
      <h2>{role === 'merchant' ? '새 가맹점 만들기' : '새 계정 만들기'}</h2>
      <p className="lead">
        {role === 'merchant'
          ? '가맹점 명부에 등록되고 바로 결제를 받을 수 있습니다'
          : `실명확인 등록과 초기 자금 지급까지 한 번에 끝납니다`}
      </p>

      <label className="p-label">{role === 'merchant' ? '가맹점 이름' : '이름'}</label>
      <input
        className="p-input"
        value={name}
        maxLength={20}
        placeholder={role === 'merchant' ? '예) 행복상회' : '예) 김지역'}
        onChange={(e) => setName(e.target.value)}
      />

      {role === 'merchant' && (
        <>
          <label className="p-label" style={{ marginTop: 18 }}>
            업종
          </label>
          <div className="chips">
            {BIZ_CODES.map(([code, label]) => (
              <button
                key={code}
                className={`chip ${biz === code ? 'on' : ''}`}
                onClick={() => setBiz(code)}
              >
                {label}
              </button>
            ))}
          </div>
        </>
      )}

      {err && (
        <div style={{ marginTop: 14 }}>
          <Banner tone="bad">{err}</Banner>
        </div>
      )}

      <div style={{ marginTop: 22 }}>
        <Banner>
          지갑 2개(수탁형 지자체지갑 · 개인지갑)가 생성되고, 지자체 컨트랙트에
          실명확인이 등록됩니다{role === 'user' ? ` · 초기 자금이 지급됩니다` : ''}.
        </Banner>
      </div>

      <div className="foot-row" style={{ marginTop: 18 }}>
        <button className="btn-ghost" onClick={onCancel}>
          돌아가기
        </button>
        <button className="btn-block" disabled={!name.trim()} onClick={submit}>
          만들기
        </button>
      </div>
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="cfield">
      <span className="k">{label}</span>
      {children}
      {hint && <span className="cnote">{hint}</span>}
    </label>
  );
}

const STATUS_LABEL: Record<string, string> = {
  pending_approval: '가맹점 승인 대기',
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
  s === 'completed' ? 'done' : ['failed', 'rejected', 'expired'].includes(s) ? 'no'
    : s === 'pending_approval' ? 'wait' : 'ok';

export function StatusBadge({ status }: { status: string }) {
  return <span className={`stag ${statusTone(status)}`}>{statusLabel(status)}</span>;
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
export function ExplorerLink({ href, children }: { href?: string | null; children: ReactNode }) {
  if (!href) return <span className="mono">{children}</span>;
  return (
    <a className="xlink mono" href={href} target="_blank" rel="noreferrer">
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
