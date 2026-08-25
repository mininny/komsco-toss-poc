import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ConsoleShell,
  Panel,
  Stat,
  Pill,
  Ic,
  ExplorerLink,
  api,
  getToken,
  useAutoSession,
  usePoll,
  useSSE,
  useToasts,
  won,
  num,
  shortAddr,
  type NavItem,
} from '@chak/ui';
import { leaveApp, leaveDemo } from '../session.ts';

/**
 * Admin console — side-nav structure, as inside the product.
 *
 * One screen answers, in order: what happened, how an auditor sees shielded
 * transactions, and what it costs against the current system. An operations
 * tool outside the design document's 12 screens.
 *
 * The budget-planning screen is gone — it was never a value an operator sets by
 * hand mid-demo, and the dashboard's '할인 예산 잔액' shows what is left.
 */

type Tab = 'dash' | 'logs' | 'audit' | 'report';

export function AdminApp() {
  // The seed creates exactly one admin persona — nothing to pick, so nothing is asked
  const { me, booting, error } = useAutoSession('admin');
  const [tab, setTab] = useState<Tab>('dash');
  const { toasts, push, dismiss } = useToasts();

  const metrics = usePoll<any>(() => api('/admin/metrics'), 3000, [me?.id]);
  // The feed is only a signal to re-read the metrics. The audit screen fetches
  // the transaction list itself (a read that leaves its own audit trail), so
  // there is nothing to accumulate here.
  useSSE('/admin/feed', () => void metrics.refresh(), !!me && !!getToken());

  const m = metrics.data;
  const nav: NavItem[] = [
    { id: 'dash', label: '대시보드', icon: 'grid' },
    { id: 'logs', label: '실시간 로그', icon: 'blocks' },
    { id: 'audit', label: '감사 로그', icon: 'eye' },
    { id: 'report', label: '비용 리포트', icon: 'chart' },
  ];

  const shell = (children: ReactNode) => (
    <ConsoleShell
      nav={nav}
      active={tab}
      onNav={(t) => setTab(t as Tab)}
      toasts={toasts}
      onDismissToast={dismiss}
      onExit={leaveDemo}
      onLeave={leaveApp()}
    >
      {children}
    </ConsoleShell>
  );

  if (booting) return shell(<div className="cnote">콘솔을 여는 중…</div>);
  if (!me) {
    return shell(
      <div className="banner bad" style={{ maxWidth: 520 }}>
        <Ic n="warn" className="ic sm" />
        <p>
          운영자 콘솔을 열지 못했습니다.
          <span className="cnote"> ({error || '알 수 없는 오류'})</span>
        </p>
      </div>,
    );
  }

  return shell(
    <>
      {tab === 'dash' && <Dash m={m} />}
      {tab === 'logs' && <LiveLogs enabled={tab === 'logs'} />}
      {tab === 'audit' && <Audit push={push} />}
      {tab === 'report' && <Report />}
    </>,
  );
}

/** Rows per page — an audit table is skimmed, not read through in one sitting */
const PAGE_SIZE = 25;

const stamp = (at: string) =>
  new Date(at).toLocaleString('ko-KR', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

// ─── Backend live log ──────────────────────────────────────────────

type ActivitySource = 'api' | 'backend' | 'database' | 'contract' | 'privacy-boost' | 'system';
type ActivityLevel = 'debug' | 'info' | 'warn' | 'error';
type ActivityEntry = {
  id: string;
  at: string;
  level: ActivityLevel;
  source: ActivitySource;
  message: string;
  details: Record<string, unknown>;
};

const SOURCE_LABEL: Record<ActivitySource, string> = {
  api: 'API',
  backend: '백엔드',
  database: '상태 전이',
  contract: '컨트랙트',
  'privacy-boost': '프라이버시 부스트',
  system: '시스템',
};

const LEVEL_LABEL: Record<ActivityLevel, string> = {
  debug: '상세',
  info: '정보',
  warn: '경고',
  error: '오류',
};

const DETAIL_LABEL: Record<string, string> = {
  operation: '작업',
  entity: '대상 종류',
  table: '대상 종류',
  id: 'ID',
  entityId: '대상 ID',
  from: '출발·이전',
  to: '도착·다음',
  amount: '금액',
  status: '상태',
  previousStatus: '이전 상태',
  action: '동작',
  relayer: '릴레이어',
  transactionHash: '트랜잭션 해시',
  poolTransactionHash: '풀 트랜잭션 해시',
  transactionId: '트랜잭션 ID',
  blockNumber: '블록',
  gasUsed: '가스 사용량',
  durationMs: '소요 시간(ms)',
  requestId: '요청 ID',
  actorId: '사용자 ID',
  demoUser: '데모 계정',
  role: '권한',
  error: '오류',
  err: '오류',
  owner: '소유자',
  accountId: 'PB 계정 ID',
  token: '토큰',
  contract: '컨트랙트',
  nonce: '논스',
  attempt: '시도',
  chainId: '체인 ID',
  port: '포트',
  adapter: '어댑터',
  ready: '준비 상태',
  poolAddress: '풀 주소',
  relayAddress: '릴레이 주소',
  tokenRegistryAddress: '토큰 레지스트리',
  tokenId: '토큰 ID',
  privacyAdapter: '프라이버시 어댑터',
  poolHoldings: '풀 보유량',
  totalShielded: '은닉 잔액 합',
  entries: '조회 건수',
  limit: '조회 한도',
  auditor: '감사자',
  target: '조회 대상',
  topic: '이벤트 채널',
  cancelId: '취소 ID',
  branch: '처리 경로',
  slug: '식별자',
  index: '순번',
  removed: '삭제 건수',
  address: '주소',
  privacy: '프라이버시 모드',
  collateral: '담보',
  issued: '발행량',
  shielded: '은닉 잔액',
  onchain: '온체인 논스',
  availableBalance: '사용 가능 잔액',
  server: 'PB 서버',
};

const VALUE_LABEL: Record<string, string> = {
  created: '생성됨',
  provisioning: '프로비저닝 중',
  active: '활성',
  prepared: '준비됨',
  submitting: '제출 중',
  submitted: '제출됨',
  pending: '대기 중',
  pending_approval: '승인 대기',
  approved: '승인됨',
  executing: '실행 중',
  pb_submitted: '은닉 전송 제출됨',
  chain_submitted: '체인 제출됨',
  chain_confirmed: '체인 확정',
  shield_submitted: '은닉 예치 제출됨',
  preconfirmed: '사전 확정',
  unshield_submitted: '은닉 인출 제출됨',
  unshielded: '은닉 인출 완료',
  redeem_submitted: '상환 제출됨',
  post_shield: '은닉 예치 후처리',
  completed: '완료',
  failed: '실패',
  rejected: '거절됨',
  expired: '만료됨',
  outcome_unknown: '결과 확인 중',
  mined: '체인 확정',
  queued: '대기열 등록',
  reverted: '되돌림',
  user: '사용자',
  merchant: '가맹점',
  admin: '운영자',
  shield: '은닉 예치',
  send: '은닉 전송',
  unshield: '은닉 인출',
  charges: '충전',
  payments: '결제',
  redemptions: '정산 상환',
  withdrawals: '가맹점 출금',
  cancel_requests: '결제 취소',
  pb: 'Privacy Boost',
};

const IMPORTANT_DETAILS = [
  'operation',
  'entityId',
  'from',
  'to',
  'amount',
  'status',
  'previousStatus',
  'action',
  'relayer',
  'transactionHash',
  'blockNumber',
  'gasUsed',
  'durationMs',
  'requestId',
  'actorId',
  'role',
  'error',
];

function logTime(at: string) {
  return new Date(at).toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
    hour12: false,
  });
}

function displayValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'string') {
    if (/^0x[a-f\d]{64}$/i.test(value)) return `${value.slice(0, 10)}…${value.slice(-8)}`;
    if (/^0x[a-f\d]{40}$/i.test(value)) return shortAddr(value);
    const translated = value
      .split(' | ')
      .map((part) => VALUE_LABEL[part] ?? part)
      .join(' | ');
    if (
      translated !== value ||
      ['status', 'previousStatus', 'from', 'to', 'role', 'entity', 'adapter'].includes(key)
    ) {
      return translated;
    }
    return value;
  }
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? '예' : '아니요';
  return String(value);
}

function detailLine(details: Record<string, unknown>) {
  const ordered = [
    ...IMPORTANT_DETAILS.filter((key) => key in details),
    ...Object.keys(details).filter((key) => !IMPORTANT_DETAILS.includes(key)),
  ];
  return ordered
    .map((key) => `${DETAIL_LABEL[key] ?? key}=${displayValue(key, details[key])}`)
    .join('  ·  ');
}

function LiveLogs({ enabled }: { enabled: boolean }) {
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [paused, setPaused] = useState(false);
  const [verbose, setVerbose] = useState(false);
  const [query, setQuery] = useState('');
  const [sources, setSources] = useState<Set<ActivitySource>>(new Set());
  const logRef = useRef<HTMLDivElement>(null);

  useSSE(
    '/admin/activity-feed',
    (_type, value) => {
      if (!value?.id) return;
      setEntries((current) => {
        if (current.some((entry) => entry.id === value.id)) return current;
        return [...current, value as ActivityEntry].slice(-1_000);
      });
    },
    enabled && !!getToken(),
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (!verbose && entry.level === 'debug') return false;
      if (sources.size && !sources.has(entry.source)) return false;
      if (!needle) return true;
      return `${entry.source} ${entry.level} ${entry.message} ${JSON.stringify(entry.details)}`
        .toLowerCase()
        .includes(needle);
    });
  }, [entries, query, sources, verbose]);

  useEffect(() => {
    if (!paused) logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [filtered.length, paused]);

  const toggleSource = (source: ActivitySource) => {
    setSources((current) => {
      const next = new Set(current);
      if (next.has(source)) next.delete(source);
      else next.add(source);
      return next;
    });
  };

  return (
    <section className="cpage live-logs-page">
      <div className="cpage__head">
        <div>
          <h3>실시간 로그</h3>
        </div>
        <div className="head-actions">
          <span className={`badge ${paused ? 'warn' : 'good'}`}>
            <span className="live-dot" />
            {paused ? '일시정지' : '실시간'}
          </span>
          <button className="mini-btn" onClick={() => setPaused((value) => !value)}>
            {paused ? '재개' : '일시정지'}
          </button>
          <button className="mini-btn" onClick={() => setEntries([])}>
            지우기
          </button>
        </div>
      </div>

      <div className="log-toolbar">
        <input
          className="cinput log-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="작업 ID, 해시, 주소, 메시지 검색…"
          aria-label="실시간 로그 검색"
        />
        <label className="log-verbose">
          <input
            type="checkbox"
            checked={verbose}
            onChange={(event) => setVerbose(event.target.checked)}
          />
          조회·상세 로그 포함
        </label>
      </div>

      <div className="log-filters" aria-label="로그 분류 필터">
        {(Object.keys(SOURCE_LABEL) as ActivitySource[]).map((source) => (
          <button
            key={source}
            className={`log-filter source-${source} ${sources.has(source) ? 'active' : ''}`}
            onClick={() => toggleSource(source)}
          >
            {SOURCE_LABEL[source]}
          </button>
        ))}
        {sources.size > 0 && (
          <button className="log-filter" onClick={() => setSources(new Set())}>
            전체
          </button>
        )}
        <span className="log-count">{filtered.length.toLocaleString()}줄</span>
      </div>

      <div
        className="live-log"
        ref={logRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
      >
        {filtered.map((entry) => (
          <div key={entry.id} className={`log-line level-${entry.level}`}>
            <time>{logTime(entry.at)}</time>
            <span className={`log-source source-${entry.source}`}>
              {SOURCE_LABEL[entry.source]}
            </span>
            <span className={`log-level ${entry.level}`}>{LEVEL_LABEL[entry.level]}</span>
            <div className="log-copy">
              <div className="log-message">{entry.message}</div>
              {Object.keys(entry.details).length > 0 && (
                <div className="log-details">{detailLine(entry.details)}</div>
              )}
            </div>
          </div>
        ))}
        {!filtered.length && (
          <div className="log-empty">
            {paused ? '로그 표시가 일시정지되었습니다.' : '백엔드 활동을 기다리는 중…'}
          </div>
        )}
      </div>
      <p className="log-safety">
        비밀정보를 제거한 운영 메타데이터만 표시합니다. 키, 인증 헤더, 복구 문구, 원시 calldata,
        서명된 트랜잭션과 PB 인증정보는 브라우저 로그로 전송하지 않습니다.
      </p>
    </section>
  );
}

// ─── Gauges ────────────────────────────────────────────────────────
function Dash({ m }: any) {
  if (!m) return <div className="cnote">불러오는 중…</div>;

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>대시보드</h3>
      </div>

      <div className="stat-row">
        <Stat label="결제" value={`${num(m.volume.payments)}건`} />
        <Stat label="충전" value={`${num(m.volume.charges)}건`} />
        <Stat
          label="환불 승인 대기"
          value={`${num(m.volume.cancels_pending)}건`}
          tone={m.volume.cancels_pending ? 'bad' : undefined}
        />
        <Stat
          label="할인 예산 잔액"
          value={won(m.subsidy.available)}
          tone={BigInt(m.subsidy.available) === 0n ? 'bad' : undefined}
        />
      </div>

      <Panel title="활동 내역">
        <div className="tablescroll">
          <table className="ctable">
            <tbody>
              {Object.entries(m.volume).map(([k, v]) => (
                <tr key={k}>
                  <td>{VOLUME_LABEL[k] ?? k}</td>
                  <td className="tnum">{num(v as number)}건</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </section>
  );
}

const VOLUME_LABEL: Record<string, string> = {
  charges: '충전 완료',
  payments: '결제',
  redemptions: '정산',
  withdrawals: '출금',
  cancels_completed: '취소 완료',
  cancels_failed: '취소 실패·거절',
  cancels_pending: '취소 승인 대기',
};

// ─── Audit log ─────────────────────────────────────────────────────

const AUDIT_KIND: Record<string, string> = {
  shield: '예치',
  send: '은닉 전송',
  unshield: '인출',
  change: '거스름',
};

/**
 * A transfer whose sender and recipient match is change, not a payment.
 *
 * The pool moves whole notes: spending 40,000 out of a 50,000 note returns
 * 10,000 to the sender, and the PB indexer records that as a transfer too. Left
 * alone, '이서연 → 이서연 200,000원' read as a payment and inflated both the
 * count and the amount.
 *
 * The API now folds spent notes and change into an event's parts, so only
 * unmatched ones reach here. They still get labelled — failing to fold must not
 * make them read as payments.
 */
const isChange = (e: any) =>
  e.kind === 'send' && e.from && e.to && e.from.toLowerCase() === e.to.toLowerCase();
const kindOf = (e: any) => (isChange(e) ? 'change' : e.kind);

/** A row built by summing notes — the ref is ours, not PB's */
const isSummed = (e: any) => typeof e.ref === 'string' && e.ref.startsWith('chak:op:');

/** Name of the wallet outside the pool, which differs per role */
const OPEN_WALLET: Record<string, string> = {
  merchant: '가맹점 지갑',
  user: '지자체지갑',
  admin: '운영 지갑',
};

/**
 * Both parties. Deposits and withdrawals left one side blank because that side
 * is the pool.
 *
 * A '—' erases where the money came from and went. The blank side is the pool,
 * but the slot inside it still belongs to the same person, so the name stays and
 * only the wallet is renamed: deposit runs own wallet → own shielded balance,
 * withdrawal the reverse.
 *
 * Shielded transfers are shielded on both sides and go unlabelled — the type
 * pill already says so, and the same tag twice per row buries what actually
 * differs (the person).
 */
function parties(e: any): [string, string | null][] {
  const name = (addr: string | null, nm: string | null) => nm ?? shortAddr(addr) ?? '—';
  if (e.kind === 'shield' || e.kind === 'unshield') {
    const owner = name(e.from ?? e.to, e.fromName ?? e.toName);
    const wallet = OPEN_WALLET[e.fromRole ?? e.toRole] ?? '지갑';
    return e.kind === 'shield'
      ? [
          [owner, wallet],
          [owner, '은닉 잔액'],
        ]
      : [
          [owner, '은닉 잔액'],
          [owner, wallet],
        ];
  }
  return [
    [name(e.from, e.fromName), null],
    [name(e.to, e.toName), null],
  ];
}

/**
 * Audit log — open to anyone already inside the admin console.
 *
 * One event, one row. Auditor view and outside view used to sit in two columns
 * that had to be paired by eye, and the right one drew PB's internal id
 * (pb:audit:…) in the transaction-hash slot as though it were a hash.
 *
 * The line "shielded transfers have no on-chain transaction" is gone too: true
 * for the mock, but under PB a relayer really does call the pool contract. What
 * is missing is not the transaction but the parties and amount inside it, and
 * the link lets an auditor check that directly.
 *
 * Public/private is a filter axis only, no longer a column — the per-row pill
 * repeated what the type already said (deposit and withdrawal public, shielded
 * transfer private), as did the paragraph above the table.
 *
 * The dashboard's separate '시스템 이벤트 이력' drew these same events from
 * another angle. One table remains, here, and it inherited what that one had:
 * paging, and a handle to expand a row into the raw addresses and PB ref that
 * names hide.
 */
function Audit({ push }: any) {
  // The address being typed is held apart from the one actually queried. The
  // input used to be the query, so every keystroke performed an audit read —
  // and a read leaves an on-chain trail, so it must wait for the 조회 button.
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState('');
  const [kind, setKind] = useState('all');
  const [exposure, setExposure] = useState('all');
  const [page, setPage] = useState(0);
  // Expanded rows; turning the page collapses them again
  const [open, setOpen] = useState<Set<string>>(new Set());

  const entries = usePoll<any[]>(() => api(`/admin/audit${target ? `?target=${target}` : ''}`), 0, [
    target,
  ]);
  const reads = usePoll<any[]>(() => api('/admin/audit/reads'), 0, []);
  const all = entries.data ?? [];

  // The read history has to be fetched after the read is recorded, or the row
  // just written is missing. Refreshing both at once yields a list without it.
  useEffect(() => {
    if (entries.data) void reads.refresh();
  }, [entries.data, reads.refresh]);

  // The change axis appears only when unmatched change actually exists — a
  // filter that is always empty is a trap that opens onto an empty table
  const hasChange = useMemo(() => all.some(isChange), [all]);
  useEffect(() => {
    if (kind === 'change' && !hasChange) setKind('all');
  }, [kind, hasChange]);

  const rows = useMemo(
    () =>
      all.filter((e) => {
        const k = kindOf(e);
        if (kind !== 'all' && k !== kind) return false;
        if (exposure === 'public') return e.kind !== 'send';
        if (exposure === 'private') return e.kind === 'send';
        return true;
      }),
    [all, kind, exposure],
  );
  // Filtering shrinks the page count. Standing on page 3 when the result has
  // one page would render blank, so clamp into range on every render
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const at = Math.min(page, pages - 1);
  const shown = rows.slice(at * PAGE_SIZE, at * PAGE_SIZE + PAGE_SIZE);
  const first = rows.length ? at * PAGE_SIZE + 1 : 0;
  const last = at * PAGE_SIZE + shown.length;
  const filtered = kind !== 'all' || exposure !== 'all';

  const goPage = (n: number) => {
    setPage(n);
    setOpen(new Set());
  };
  const pick = (set: (v: string) => void) => (v: string) => {
    set(v);
    goPage(0);
  };

  const look = () => {
    const next = query.trim();
    // usePoll refetches by itself when the target changes; calling refresh too
    // would record the same audit read twice
    if (next === target) void entries.refresh();
    else setTarget(next);
    goPage(0);
    push('감사 열람이 기록되었습니다', 'ok');
  };

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>감사 로그</h3>
        <div className="head-actions">
          <input
            className="cinput mono"
            style={{ width: 240 }}
            placeholder="대상 주소 (비우면 전체)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') look();
            }}
          />
          <button className="mini-btn primary" onClick={look}>
            조회
          </button>
        </div>
      </div>

      <Panel
        title="거래 열람"
        right={
          <div className="filterbar">
            <Seg
              value={kind}
              onChange={pick(setKind)}
              options={[
                { v: 'all', label: '전체' },
                { v: 'shield', label: '예치' },
                { v: 'send', label: '은닉 전송' },
                { v: 'unshield', label: '인출' },
                ...(hasChange ? [{ v: 'change', label: '거스름' }] : []),
              ]}
            />
            <Seg
              value={exposure}
              onChange={pick(setExposure)}
              options={[
                { v: 'all', label: '노출 전체' },
                { v: 'public', label: '공개' },
                { v: 'private', label: '비공개' },
              ]}
            />
          </div>
        }
      >
        {!!rows.length && (
          <div className="cnote" style={{ marginBottom: 10 }}>
            {filtered ? '조건에 맞는' : '전체'} {num(rows.length)}건 중 {num(first)}–{num(last)}번째
          </div>
        )}
        <div className="tablescroll">
          <table className="ctable audit-table">
            <thead>
              <tr>
                {/* Expander column. It carries no header because the act of
                    opening is its own label */}
                <th className="expcell" aria-label="낱낱 펼치기" />
                <th>시각</th>
                <th>유형</th>
                <th>당사자</th>
                <th className="tnum">금액</th>
                <th>트랜잭션</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((e) => {
                const k = kindOf(e);
                const expanded = open.has(e.ref);
                return (
                  <Fragment key={e.ref}>
                    <tr>
                      <td className="expcell">
                        <button
                          className={`exp ${expanded ? 'on' : ''}`}
                          aria-expanded={expanded}
                          aria-label={`거래 낱낱 ${expanded ? '접기' : '펼치기'}`}
                          onClick={() =>
                            setOpen((prev) => {
                              const next = new Set(prev);
                              if (!next.delete(e.ref)) next.add(e.ref);
                              return next;
                            })
                          }
                        >
                          <Ic n="chevron" className="ic sm" />
                        </button>
                      </td>
                      <td className="cnote nowrap">{stamp(e.at)}</td>
                      <td className="nowrap">
                        <Pill tone={k === 'change' ? 'off' : 'info'}>{AUDIT_KIND[k] ?? k}</Pill>
                      </td>
                      <td>
                        <span className="flowcell">
                          {parties(e).map(([who, wallet], i) => (
                            <Fragment key={i}>
                              {i > 0 && <Ic n="chevron" className="ic sm" />}
                              <span>
                                {who}
                                {wallet && <span className="cnote"> ({wallet})</span>}
                              </span>
                            </Fragment>
                          ))}
                        </span>
                      </td>
                      <td className="tnum">{won(e.amount)}</td>
                      <td className="mono nowrap">
                        {e.tx ? (
                          <ExplorerLink href={e.tx.explorer}>{shortAddr(e.tx.hash)}</ExplorerLink>
                        ) : (
                          <span className="cnote">—</span>
                        )}
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="substep">
                        {/* Details span the whole row instead of the columns.
                            Raw addresses inside one cell made column widths
                            recompute on every expand, jolting the table */}
                        <td className="subdetail-cell" colSpan={6}>
                          <dl className="subdetail">
                            {/* The side without an address is the pool; name
                                whose slot it is instead of a raw address */}
                            <Detail
                              k="보낸 곳"
                              v={e.from ?? poolSide(e, 'from')}
                              name={e.from ? e.fromName : null}
                              plain={!e.from}
                            />
                            <Detail
                              k="받는 곳"
                              v={e.to ?? poolSide(e, 'to')}
                              name={e.to ? e.toName : null}
                              plain={!e.to}
                            />
                            {!isSummed(e) && <Detail k="PB 참조" v={e.ref} />}
                            {e.tx && <Detail k="트랜잭션 해시" v={e.tx.hash} />}
                            {e.memo && <Detail k="메모" v={e.memo} plain />}
                            {/* Notes this event spent, and the remainder that
                                came back. One transaction, so they unfold here
                                rather than as rows of their own */}
                            <Notes
                              k="쓴 노트"
                              of={(e.parts ?? []).filter((p: any) => !isChange(p))}
                            />
                            <Notes k="거스름" of={(e.parts ?? []).filter(isChange)} />
                          </dl>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {!rows.length && (
                <tr>
                  <td colSpan={6} className="cnote" style={{ textAlign: 'center', padding: 22 }}>
                    조건에 맞는 기록이 없습니다
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {pages > 1 && (
          <div className="pager">
            <button className="mini-btn" disabled={at === 0} onClick={() => goPage(0)}>
              처음
            </button>
            <button className="mini-btn" disabled={at === 0} onClick={() => goPage(at - 1)}>
              <Ic n="back" className="ic sm" />
              이전
            </button>
            <span className="cnote">
              {num(at + 1)} / {num(pages)} 페이지
            </span>
            <button className="mini-btn" disabled={at + 1 >= pages} onClick={() => goPage(at + 1)}>
              다음
              <Ic n="chevron" className="ic sm" />
            </button>
            <button
              className="mini-btn"
              disabled={at + 1 >= pages}
              onClick={() => goPage(pages - 1)}
            >
              마지막
            </button>
          </div>
        )}
      </Panel>

      <div style={{ marginTop: 16 }}>
        <Panel
          title="열람 이력"
          note="누가 언제 무엇을 열어 봤는지 남습니다. PB 프로파일에서는 AuditGateway가 열람 증적을 온체인에도 기록합니다."
        >
          <div className="tablescroll">
            <table className="ctable">
              <thead>
                <tr>
                  <th>감사자</th>
                  <th>대상</th>
                  <th>시각</th>
                </tr>
              </thead>
              <tbody>
                {(reads.data ?? []).slice(0, 15).map((r: any) => (
                  <tr key={r.id}>
                    <td className="mono">{shortAddr(r.auditor)}</td>
                    <td className="mono">{r.target ? shortAddr(r.target) : '전체'}</td>
                    <td className="cnote nowrap">{stamp(r.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
    </section>
  );
}

/**
 * One item of an expanded row — the raw value that names and short hashes hide
 * while collapsed.
 *
 * What an auditor does on this screen is confirm "is this the right address",
 * so the address must be complete, not abbreviated.
 */
function Detail({
  k,
  v,
  name,
  plain,
}: {
  k: string;
  v?: string | null;
  name?: string | null;
  plain?: boolean;
}) {
  return (
    <>
      <dt>{k}</dt>
      <dd className={plain ? '' : 'mono'}>
        {v ?? '—'}
        {name ? <span className="cnote"> · {name}</span> : null}
      </dd>
    </>
  );
}

/** The side with no address — that person's slot inside the pool */
function poolSide(e: any, side: 'from' | 'to'): string {
  const [who, wallet] = parties(e)[side === 'from' ? 0 : 1]!;
  return wallet ? `${who} (${wallet})` : who;
}

/**
 * Unfolds the notes one event spent.
 *
 * The pool spends whole notes and returns the remainder, so a single 11,000원
 * payment is recorded as spending notes of 10,000 and 9,000 and getting 8,000
 * back. The table keeps one row per event; the arithmetic shows on expand.
 */
function Notes({ k, of }: { k: string; of: any[] }) {
  if (!of.length) return null;
  return (
    <>
      <dt>{k}</dt>
      <dd>
        {of.map((p) => (
          <div key={p.ref}>
            {won(p.amount)}
            <span className="cnote mono"> · {p.ref}</span>
          </div>
        ))}
      </dd>
    </>
  );
}

/** Small segmented filter that sits above the table */
function Seg({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { v: string; label: string }[];
}) {
  return (
    <div className="seg" role="group">
      {options.map((o) => (
        <button
          key={o.v}
          className={`seg__b ${value === o.v ? 'on' : ''}`}
          aria-pressed={value === o.v}
          onClick={() => onChange(o.v)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ─── Cost report ───────────────────────────────────────────────────

function Report() {
  const [merchants, setMerchants] = useState(500_000);
  const [days, setDays] = useState(250);
  const [charges, setCharges] = useState(1_200_000);
  const r = usePoll<any>(
    () =>
      api(
        `/admin/report?merchants=${merchants}&settlementDaysPerYear=${days}&chargesPerYear=${charges}`,
      ),
    0,
    [merchants, days, charges],
  );
  const d = r.data;

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>비용 리포트 (예시)</h3>
      </div>

      {d && (
        <div className="compare">
          <div className="col2 cur">
            <h5>현행 시스템 (연간)</h5>
            <div className="cost tnum">
              {num(d.annualModel.current.totalKrw)}
              <small>원</small>
            </div>
            <ul>
              <li>
                <span>충전 이체 (오픈뱅킹)</span>
                <span>{d.perTxKrw.current_openbanking}원/건</span>
              </li>
              <li>
                <span>정산 이체 (펌뱅킹)</span>
                <span>{d.perTxKrw.current_firmbanking}원/건</span>
              </li>
              <li>
                <span>정산 주기</span>
                <span>D+1~2</span>
              </li>
              <li>
                <span>대사 업무</span>
                <span>수작업</span>
              </li>
            </ul>
          </div>
          <div className="col2 new">
            <h5>토큰화 시스템 (연간)</h5>
            <div className="cost tnum">
              {num(d.annualModel.tokenized.totalKrw)}
              <small>원</small>
            </div>
            <ul>
              <li>
                <span>충전 (온체인)</span>
                <span>{d.perTxKrw.charge}원/건</span>
              </li>
              <li>
                <span>정산 (온체인)</span>
                <span>{d.perTxKrw.redeem}원/건</span>
              </li>
              <li>
                <span>정산 주기</span>
                <span>D+0</span>
              </li>
              <li>
                <span>대사 업무</span>
                <span>소멸 (I1)</span>
              </li>
            </ul>
          </div>
        </div>
      )}

      <div className="assume">
        <label>
          가맹점 수: {merchants.toLocaleString()}
          <input
            type="range"
            min={100}
            max={1_000_000}
            step={100}
            value={merchants}
            onChange={(e) => setMerchants(+e.target.value)}
          />
        </label>
        <label>
          연간 정산일: {days}
          <input
            type="range"
            min={12}
            max={365}
            value={days}
            onChange={(e) => setDays(+e.target.value)}
          />
        </label>
        <label>
          연간 충전 건수: {charges.toLocaleString()}
          <input
            type="range"
            min={10000}
            max={10_000_000}
            step={10000}
            value={charges}
            onChange={(e) => setCharges(+e.target.value)}
          />
        </label>
        {d && (
          <div className="savings">
            <span className="s">연간 절감액 ({d.annualModel.savingPct}%)</span>
            <b className="tnum">{won(d.annualModel.savingKrw)}</b>
          </div>
        )}
      </div>
    </section>
  );
}
