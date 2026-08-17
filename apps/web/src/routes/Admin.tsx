import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AuditLock, ConsoleShell, Panel, Stat, Pill, Field, Ic, PersonaPicker, ExplorerLink,
  AUDIT_EXPIRED_EVENT, api, clearAudit, idem, clearAuth, embedded, getToken, hasAudit, pinnedRole,
  restoreSession, usePoll, useSSE, useToasts,
  won, num, shortAddr, hhmm, type NavItem, type Persona,
} from '@chak/ui';
import { navigate } from '../App.tsx';

/**
 * 역할 선택 화면으로 나가기.
 *
 * 오리진이 한 역할에 고정된 배포에는 돌아갈 곳이 없고, 나란히 보기(/stage)의
 * iframe 안에서는 눌러 봐야 프레임 안에서만 이동하므로 둘 다 감춘다.
 */
const leaveApp = () => (pinnedRole() || embedded() ? undefined : () => navigate('/'));

/**
 * 운영자 콘솔 — 제품 내부의 사이드 내비 구조.
 *
 * 화면 하나에 "발행과 담보가 맞는가(I1·I3)", "은닉된 거래를 감사자는 어떻게
 * 보는가", "명부·예산을 어떻게 통제하는가", "현행 대비 비용이 얼마인가"를
 * 차례로 놓았다. 설계 문서의 12개 화면 밖에 있는 운영 도구다.
 */

type Tab = 'dash' | 'logs' | 'audit' | 'members' | 'policy' | 'report';

export function AdminApp() {
  const [me, setMe] = useState<Persona | null>(null);
  const [booting, setBooting] = useState(true);
  const [tab, setTab] = useState<Tab>('dash');
  const { toasts, push } = useToasts();

  useEffect(() => {
    restoreSession()
      .then((p) => p?.role === 'admin' && setMe(p))
      .finally(() => setBooting(false));
  }, []);

  const metrics = usePoll<any>(() => api('/admin/metrics'), 3000, [me?.id]);
  const snapshot = usePoll<any[]>(() => api('/admin/snapshot'), 5000, [me?.id]);
  // 피드는 게이지를 새로 읽는 신호로만 쓴다. 이벤트 목록은 이력 표가 서버에서
  // 직접 읽으므로(EventTable) 여기서 쌓아 둘 이유가 없다.
  useSSE('/admin/feed', () => void metrics.refresh(), !!me && !!getToken());

  const m = metrics.data;
  const nav: NavItem[] = [
    { id: 'dash', label: '대시보드', icon: 'grid' },
    { id: 'logs', label: '실시간 로그', icon: 'blocks' },
    { id: 'audit', label: '감사 로그', icon: 'eye' },
    { id: 'members', label: '회원 · 가맹점', icon: 'members' },
    { id: 'policy', label: '정책 차단', icon: 'ban' },
    { id: 'report', label: '비용 리포트', icon: 'chart' },
  ];

  const shell = (children: ReactNode) => (
    <ConsoleShell
      nav={nav}
      active={tab}
      onNav={(t) => setTab(t as Tab)}
      toasts={toasts}
      onExit={me ? () => {
        clearAuth();
        setMe(null);
      } : undefined}
      onLeave={leaveApp()}
    >
      {children}
    </ConsoleShell>
  );

  if (booting) return shell(<div className="cnote">불러오는 중…</div>);
  if (!me) {
    return shell(
      <div style={{ maxWidth: 420 }}>
        <PersonaPicker
          role="admin"
          title="운영자 콘솔"
          lead="감사자 권한으로 중앙원장을 엽니다"
          onPicked={setMe}
        />
      </div>,
    );
  }

  return shell(
    <>
      {tab === 'dash' && <Dash m={m} snapshot={snapshot.data ?? []} />}
      {tab === 'logs' && <LiveLogs enabled={tab === 'logs'} />}
      {tab === 'audit' && <Audit push={push} />}
      {tab === 'members' && (
        <Members
          snapshot={snapshot.data ?? []}
          metrics={m}
          push={push}
          onDone={() => {
            void snapshot.refresh();
            void metrics.refresh();
          }}
        />
      )}
      {tab === 'policy' && <Policy />}
      {tab === 'report' && <Report />}
    </>,
  );
}

/**
 * 시스템 이벤트 이력.
 *
 * 실시간 피드가 아니다. 지금까지 이 시스템에서 일어난 모든 사용자의 상태 전이를
 * 처음부터 보존해 둔 기록이고, 화면을 열 때 한 번 읽는다.
 *
 * 스스로 갱신하지 않는 이유: 읽는 동안 표가 위에서부터 밀려 내려가면 방금 보던
 * 줄을 잃는다. 이력은 훑고 짚는 화면이므로 가만히 있어야 한다. 새 사건을 보려면
 * 새로고침을 누르거나, 흐르는 것을 보고 싶으면 '실시간 로그' 탭을 쓴다.
 */
function EventTable() {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);

  const load = async (before?: string) => {
    setBusy(true);
    try {
      const r = await api<{ total: number; events: any[] }>(
        `/admin/events?limit=200${before ? `&before=${before}` : ''}`,
      );
      setTotal(r.total);
      setRows((prev) => (before ? [...prev, ...r.events] : r.events));
    } finally {
      setBusy(false);
    }
  };

  // 열 때 한 번만. 의존성이 비어 있는 것이 의도다 — 이 표는 흐르지 않는다.
  useEffect(() => {
    void load();
  }, []);

  const shown = rows.length;

  return (
    <Panel
      title="시스템 이벤트 이력"
      right={
        <button className="mini-btn" disabled={busy} onClick={() => void load()}>
          {busy ? '불러오는 중…' : '새로고침'}
        </button>
      }
      note="지금까지 일어난 모든 사용자의 상태 전이입니다. 온체인 흔적이 있는 이벤트는 트랜잭션을 바로 열 수 있습니다."
    >
      <div className="cnote" style={{ marginBottom: 10 }}>
        전체 {num(total)}건 중 {num(shown)}건 표시
      </div>
      <div className="tablescroll">
        <table className="ctable">
          <thead>
            <tr>
              <th>시각</th>
              <th>대상</th>
              <th>상태 변화</th>
              <th>주체</th>
              <th style={{ textAlign: 'right' }}>금액</th>
              <th>트랜잭션</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}>
                <td className="cnote" style={{ whiteSpace: 'nowrap' }}>
                  {new Date(e.at).toLocaleString('ko-KR', {
                    month: '2-digit', day: '2-digit',
                    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
                  })}
                </td>
                <td>{VALUE_LABEL[e.entity] ?? e.entity}</td>
                <td className="cnote">
                  {(e.from ?? '')
                    .split('|')
                    .map((f: string) => VALUE_LABEL[f] ?? f)
                    .join(' · ')}
                  {e.from ? ' → ' : ''}
                  <b style={{ color: 'var(--p-text)' }}>{VALUE_LABEL[e.to] ?? e.to}</b>
                  {e.failureCode ? <span className="stag no" style={{ marginLeft: 6 }}>{e.failureCode}</span> : null}
                </td>
                <td>
                  {e.actor ?? '-'}
                  {e.party ? <span className="cnote"> → {e.party}</span> : null}
                </td>
                <td className="tnum" style={{ textAlign: 'right' }}>{e.amount ? won(e.amount) : '-'}</td>
                <td>
                  {e.tx ? (
                    <ExplorerLink href={e.tx.explorer}>
                      {shortAddr(e.tx.hash)}
                      {e.tx.blockNumber ? <span className="cnote"> · #{e.tx.blockNumber}</span> : null}
                    </ExplorerLink>
                  ) : (
                    <span className="cnote">—</span>
                  )}
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={6} className="cnote">
                  {busy ? '불러오는 중…' : '아직 기록된 이벤트가 없습니다'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {shown < total && (
        <div style={{ marginTop: 12 }}>
          <button className="mini-btn" disabled={busy} onClick={() => void load(rows[rows.length - 1]?.id)}>
            {busy ? '불러오는 중…' : `이전 ${num(total - shown)}건 더 보기`}
          </button>
        </div>
      )}
    </Panel>
  );
}

// ─── 백엔드 실시간 로그 ────────────────────────────────────────────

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
  'operation', 'entityId', 'from', 'to', 'amount', 'status', 'previousStatus',
  'action', 'relayer', 'transactionHash', 'blockNumber', 'gasUsed', 'durationMs',
  'requestId', 'actorId', 'role', 'error',
];

function logTime(at: string) {
  return new Date(at).toLocaleTimeString('ko-KR', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hour12: false,
  });
}

function displayValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'string') {
    if (/^0x[a-f\d]{64}$/i.test(value)) return `${value.slice(0, 10)}…${value.slice(-8)}`;
    if (/^0x[a-f\d]{40}$/i.test(value)) return shortAddr(value);
    const translated = value.split(' | ').map((part) => VALUE_LABEL[part] ?? part).join(' | ');
    if (translated !== value || ['status', 'previousStatus', 'from', 'to', 'role', 'entity', 'adapter'].includes(key)) {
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
  return ordered.map((key) => `${DETAIL_LABEL[key] ?? key}=${displayValue(key, details[key])}`).join('  ·  ');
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
        .toLowerCase().includes(needle);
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
          <p>Chak API · 컨트랙트 · Privacy Boost · 상태 머신</p>
        </div>
        <div className="head-actions">
          <span className={`badge ${paused ? 'warn' : 'good'}`}>
            <span className="live-dot" />{paused ? '일시정지' : '실시간'}
          </span>
          <button className="mini-btn" onClick={() => setPaused((value) => !value)}>
            {paused ? '재개' : '일시정지'}
          </button>
          <button className="mini-btn" onClick={() => setEntries([])}>지우기</button>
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
          <input type="checkbox" checked={verbose} onChange={(event) => setVerbose(event.target.checked)} />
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
        {sources.size > 0 && <button className="log-filter" onClick={() => setSources(new Set())}>전체</button>}
        <span className="log-count">{filtered.length.toLocaleString()}줄</span>
      </div>

      <div className="live-log" ref={logRef} role="log" aria-live="polite" aria-relevant="additions">
        {filtered.map((entry) => (
          <div key={entry.id} className={`log-line level-${entry.level}`}>
            <time>{logTime(entry.at)}</time>
            <span className={`log-source source-${entry.source}`}>{SOURCE_LABEL[entry.source]}</span>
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
          <div className="log-empty">{paused ? '로그 표시가 일시정지되었습니다.' : '백엔드 활동을 기다리는 중…'}</div>
        )}
      </div>
      <p className="log-safety">
        비밀정보를 제거한 운영 메타데이터만 표시합니다. 키, 인증 헤더, 복구 문구, 원시 calldata,
        서명된 트랜잭션과 PB 인증정보는 브라우저 로그로 전송하지 않습니다.
      </p>
    </section>
  );
}

// ─── 게이지 ────────────────────────────────────────────────────────

/** 마운트 직후 한 번 차오르게 한다 — 두 막대가 같은 길이로 멈추는 게 핵심 장면이다 */
function Gauge({ label, color, value, max }: { label: string; color: string; value: bigint; max: bigint }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const r = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(r);
  }, []);
  const pct = max > 0n ? Number((value * 1000n) / max) / 10 : 0;
  return (
    <div className="gauge__row">
      <div className="gauge__lbl">
        <span className="sw" style={{ background: color }} />
        {label}
      </div>
      <div className="gauge__track">
        <div
          className="gauge__fill"
          style={{
            right: shown ? `${Math.max(0, 100 - pct)}%` : '100%',
            background: `linear-gradient(90deg, ${color}, ${color}cc)`,
          }}
        >
          <b>{won(value)}</b>
        </div>
      </div>
    </div>
  );
}

// ─── 대시보드 ──────────────────────────────────────────────────────

function Dash({ m, snapshot }: any) {
  if (!m) return <div className="cnote">불러오는 중…</div>;

  const col = m.collateral;
  const max = BigInt(col.exchangeMkrw) > BigInt(col.lctTotalSupply)
    ? BigInt(col.exchangeMkrw)
    : BigInt(col.lctTotalSupply);
  const pool = m.pool;
  const pay = m.latency?.payment_preconfirm;

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>대시보드</h3>
        <p>실시간 · 3초 폴링</p>
      </div>

      <div className="stat-row">
        <Stat
          label="결제"
          value={`${num(m.volume.payments)}건`}
          sub={pay ? `승인 p50 ${pay.p50}ms · 목표 <1000ms` : '표본 없음'}
          subTone={pay && pay.p50 < 1000 ? 'good' : undefined}
        />
        <Stat label="충전" value={`${num(m.volume.charges)}건`} sub={`누적 할인 ${won(m.subsidy.pulledTotal)}`} />
        <Stat
          label="환불 승인 대기"
          value={`${num(m.volume.cancels_pending)}건`}
          sub="가맹점 승인 시 즉시 정산"
          tone={m.volume.cancels_pending ? 'bad' : undefined}
        />
        <Stat
          label="할인 예산 잔액"
          value={won(m.subsidy.available)}
          sub="소진 시 충전 자동 중단"
          tone={BigInt(m.subsidy.available) === 0n ? 'bad' : undefined}
        />
      </div>

      <Panel
        title="담보 일치 (중앙원장) · I1"
        right={<span className={`badge ${col.ok ? 'locked' : 'bad'}`}>{col.ok ? '1 : 1 LOCKED' : '불일치'}</span>}
      >
        <Gauge label="예치 담보" color="#1E84E5" value={BigInt(col.exchangeMkrw)} max={max} />
        <Gauge label="발행 지역화폐" color="#12A150" value={BigInt(col.lctTotalSupply)} max={max} />
        <div className={`gauge__eq ${col.ok ? '' : 'bad'}`}>
          발행량과 예치 담보가 <b>{col.ok ? '항상 일치' : `${num(col.delta)} 불일치`}</b>합니다. 장부가
          하나뿐이라 대사 업무가 사라집니다. (차이 {num(col.delta)})
        </div>
      </Panel>

      <Panel
        title="프라이버시 풀 · I3"
        right={<span className={`badge ${pool.ok ? 'good' : 'bad'}`}>{pool.ok ? '정상' : '불일치'}</span>}
      >
        <div className="cgrid">
          <div className="stat">
            <div className="k">풀 보유량 (온체인)</div>
            <div className="v tnum">{won(pool.holdings)}</div>
          </div>
          <div className="stat">
            <div className="k">은닉 잔액 합 (기장)</div>
            <div className="v tnum">{won(pool.totalShielded)}</div>
          </div>
          <div className="stat">
            <div className="k">차이</div>
            <div className={`v tnum ${pool.ok ? 'good' : 'bad'}`}>{num(pool.delta)}</div>
          </div>
        </div>
      </Panel>

      <div className="audit-split">
        <Panel title="거래량">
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

        <Panel title="가스 사용량 (측정값)">
          <div className="tablescroll">
            <table className="ctable">
              <thead>
                <tr>
                  <th>연산</th>
                  <th className="tnum">건수</th>
                  <th className="tnum">평균 gas</th>
                </tr>
              </thead>
              <tbody>
                {m.gas.map((g: any) => (
                  <tr key={g.label}>
                    <td>{g.label}</td>
                    <td className="tnum">{g.n}</td>
                    <td className="tnum mono">{num(g.avgGasUsed)}</td>
                  </tr>
                ))}
                {!m.gas.length && (
                  <tr>
                    <td colSpan={3} className="cnote">
                      아직 측정된 트랜잭션이 없습니다
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>

      <Panel title="계정 현황" flush>
        <div className="tablescroll">
          <table className="ctable">
            <thead>
              <tr>
                <th>역할</th>
                <th>이름</th>
                <th>지자체/정산 지갑</th>
                <th className="tnum">은닉 LCT</th>
                <th className="tnum">공개 LCT</th>
                <th className="tnum">정산 mKRW</th>
                <th className="tnum">개인 mKRW</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.map((s: any) => (
                <tr key={s.id}>
                  <td>
                    <span className="badge">{s.role}</span>
                  </td>
                  <td>{s.name}</td>
                  <td className="mono">
                    <ExplorerLink href={s.explorerGov}>{shortAddr(s.gov)}</ExplorerLink>
                  </td>
                  <td className="tnum">{num(s.shieldedLct)}</td>
                  <td className="tnum">{num(s.openLct)}</td>
                  <td className="tnum">{num(s.mkrwGov)}</td>
                  <td className="tnum">{num(s.mkrwPersonal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <EventTable />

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

// ─── 감사 로그 ─────────────────────────────────────────────────────

/**
 * 감사 로그 — 운영자 세션 위에 감사자 인증을 한 겹 더 요구한다.
 *
 * 운영 권한과 열람 권한을 분리하는 자리다. 결제 평문을 보는 일은 명부 관리나
 * 예산 집행과 성격이 다르므로, 같은 콘솔 안에서도 다른 계정으로 연다.
 * 토큰(1시간)이 만료되면 api()가 이벤트를 쏘고 화면은 다시 잠긴다.
 */
function Audit({ push }: any) {
  const [unlocked, setUnlocked] = useState(hasAudit);

  useEffect(() => {
    const onExpired = () => setUnlocked(false);
    window.addEventListener(AUDIT_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUDIT_EXPIRED_EVENT, onExpired);
  }, []);

  if (!unlocked) {
    return (
      <AuditLock
        onUnlocked={(auditor) => {
          setUnlocked(true);
          push(`감사자 ${auditor} 인증 완료`, 'ok');
        }}
      />
    );
  }
  return <AuditView push={push} onLock={() => {
    clearAudit();
    setUnlocked(false);
  }} />;
}

function AuditView({ push, onLock }: any) {
  const [target, setTarget] = useState('');
  const entries = usePoll<any[]>(
    () => api(`/admin/audit${target ? `?target=${target}` : ''}`),
    0,
    [target],
  );
  const reads = usePoll<any[]>(() => api('/admin/audit/reads'), 0, []);
  const all = entries.data ?? [];
  // 온체인에 흔적이 남는 것은 예치·인출뿐이다. 결제(send)는 풀 안에서 끝난다.
  const onchain = all.filter((e) => e.kind !== 'send');

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>감사 로그</h3>
        <p>같은 거래를 운영자와 외부 관찰자가 각각 어떻게 보는지</p>
        <div className="head-actions">
          <input
            className="cinput mono"
            style={{ width: 240 }}
            placeholder="대상 주소 (비우면 전체)"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
          <button
            className="mini-btn primary"
            onClick={() => {
              void entries.refresh();
              void reads.refresh();
              push('감사 열람이 기록되었습니다', 'ok');
            }}
          >
            조회
          </button>
          <button className="mini-btn" onClick={onLock}>
            <Ic n="lock" className="ic sm" />
            잠그기
          </button>
        </div>
      </div>

      <div className="audit-split">
        <div className="audit-pane op">
          <div className="audit-pane__head">
            <Ic n="eye" className="ic sm" />
            운영자 열람 · 중앙원장 평문
          </div>
          {all.slice(0, 40).map((e) => (
            <div key={e.ref} className="arow">
              <span className="amt">{won(e.amount)}</span>
              <div className="t">{new Date(e.at).toLocaleString('ko-KR')}</div>
              <div className="flow">
                <span className="pill info">
                  {e.kind === 'send' ? '은닉 전송' : e.kind === 'shield' ? '예치' : '인출'}
                </span>
                <span>{e.fromName ?? shortAddr(e.from)}</span>
                <Ic n="chevron" className="ic sm" />
                <span>{e.toName ?? shortAddr(e.to)}</span>
              </div>
            </div>
          ))}
          {!all.length && <div className="arow empty">기록이 없습니다</div>}
        </div>

        <div className="audit-pane explorer">
          <div className="audit-pane__head">
            <Ic n="blocks" className="ic sm" />
            블록 익스플로러 · 외부 관찰자
          </div>
          {onchain.slice(0, 40).map((e) => (
            <div key={e.ref} className="xrow">
              <div className="xt">{new Date(e.at).toLocaleString('ko-KR')}</div>
              <div className="xhash">{e.ref}</div>
              <div className="xmeta">
                <span>{e.kind === 'shield' ? 'pool ← 예치' : 'pool → 인출'}</span>
                <span>{won(e.amount)}</span>
              </div>
            </div>
          ))}
          <div className="xrow">
            <div className="xshield">
              <Ic n="shield" className="ic sm" />
              결제 {all.length - onchain.length}건은 조회되지 않음
            </div>
            <div className="xmeta">
              <span>풀 내부 전송이라 온체인 트랜잭션이 발생하지 않습니다</span>
            </div>
          </div>
        </div>
      </div>

      <div style={{ marginTop: 16 }}>
        <Panel
          title="열람 이력 — 감사 자체도 감사됩니다"
          note="PB 프로파일에서는 감사자 서명으로 AuditGateway를 조회하고 열람 증적을 온체인에 남깁니다. 백엔드 로그는 시연용 조회 이력을 함께 보존합니다 (spec §7.5)."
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
                    <td className="cnote">{new Date(r.created_at).toLocaleString('ko-KR')}</td>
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

// ─── 회원 · 가맹점 ─────────────────────────────────────────────────

const MERCHANT_STATUS = ['None', 'Active', 'Suspended', 'Terminated'];

function Members({ snapshot, metrics, push, onDone }: any) {
  const [busy, setBusy] = useState('');

  const call = async (label: string, path: string, body: unknown, method = 'POST') => {
    setBusy(label);
    try {
      const r: any = await api(path, {
        method,
        body: { ...(body as Record<string, unknown>), idempotencyKey: idem() },
      });
      push('처리 완료', 'ok', 3600, String(r.hash).slice(0, 14) + '…');
      onDone();
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy('');
    }
  };

  const users = snapshot.filter((s: any) => s.role === 'user');
  const merchants = snapshot.filter((s: any) => s.role === 'merchant');

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>회원 · 가맹점</h3>
        <p>지자체 컨트랙트가 명부와 계정을 직접 통제합니다</p>
      </div>

      <Subsidy metrics={metrics} busy={busy} call={call} />

      <Panel
        title="사용자 명부 — 실명확인(KYC)"
        note="KYC가 해제되면 해당 지갑은 지역화폐를 받을 수도, 쓸 수도 없게 됩니다 (전송 훅이 차단)."
      >
        <div className="tablescroll">
          <table className="ctable">
            <thead>
              <tr>
                <th>이름</th>
                <th>지자체 지갑</th>
                <th className="tnum">은닉 LCT</th>
                <th style={{ textAlign: 'right' }}>관리</th>
              </tr>
            </thead>
            <tbody>
              {users.map((s: any) => (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td className="mono">{shortAddr(s.gov)}</td>
                  <td className="tnum">{num(s.shieldedLct)}</td>
                  <td className="acts">
                    <button
                      className="mini-btn"
                      disabled={!!busy}
                      onClick={() => call(s.id, '/admin/kyc', { address: s.gov })}
                    >
                      KYC 1년 등록
                    </button>
                    <button
                      className="mini-btn danger"
                      disabled={!!busy}
                      onClick={() => call(s.id + 'r', '/admin/kyc', { address: s.gov, revoke: true })}
                    >
                      해제
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel
        title="가맹점 명부"
        note="Suspended·Terminated 가맹점은 결제를 받을 수 없고 정산도 막힙니다. 지역·업종 코드는 PoC에서 기록만 하고 훅에서 강제하지 않습니다 (spec §4.4)."
      >
        <div className="tablescroll">
          <table className="ctable">
            <thead>
              <tr>
                <th>이름</th>
                <th>정산 지갑</th>
                <th className="tnum">미정산 LCT</th>
                <th style={{ textAlign: 'right' }}>상태 변경</th>
              </tr>
            </thead>
            <tbody>
              {merchants.map((s: any) => (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td className="mono">{shortAddr(s.gov)}</td>
                  <td className="tnum">{num(BigInt(s.shieldedLct) + BigInt(s.openLct))}</td>
                  <td className="acts">
                    {[1, 2, 3].map((st) => (
                      <button
                        key={st}
                        className={`mini-btn ${st === 1 ? 'primary' : st === 3 ? 'danger' : ''}`}
                        disabled={!!busy}
                        onClick={() =>
                          call(s.id + st, '/admin/merchants', { address: s.gov, status: st }, 'PATCH')
                        }
                      >
                        {MERCHANT_STATUS[st]}
                      </button>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <RegisterMerchant busy={busy} call={call} />
      </Panel>

      <Panel
        title="계정 동결 / 강제 회수"
        note="동결하면 결제·풀 출금·정산을 포함한 전 경로가 즉시 차단됩니다 (도난·분실 대응). 강제 회수는 동결 후 훅을 우회해 잔액을 회수하며, 모든 호출이 ForcedTransfer 이벤트로 남습니다."
      >
        <div className="tablescroll">
          <table className="ctable">
            <thead>
              <tr>
                <th>역할</th>
                <th>이름</th>
                <th>지갑</th>
                <th style={{ textAlign: 'right' }}>동작</th>
              </tr>
            </thead>
            <tbody>
              {snapshot
                .filter((s: any) => s.role !== 'admin')
                .map((s: any) => (
                  <tr key={s.id}>
                    <td>
                      <span className="badge">{s.role}</span>
                    </td>
                    <td>{s.name}</td>
                    <td className="mono">{shortAddr(s.gov)}</td>
                    <td className="acts">
                      <button
                        className="mini-btn danger"
                        disabled={!!busy}
                        onClick={() => call(s.id + 'f', '/admin/freeze', { address: s.gov, on: true })}
                      >
                        동결
                      </button>
                      <button
                        className="mini-btn"
                        disabled={!!busy}
                        onClick={() => call(s.id + 'u', '/admin/freeze', { address: s.gov, on: false })}
                      >
                        해제
                      </button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
        <ForceRecover snapshot={snapshot} busy={busy} call={call} />
      </Panel>

      <Onramp snapshot={snapshot} busy={busy} call={call} />
    </section>
  );
}

function Subsidy({ metrics, busy, call }: any) {
  const [amount, setAmount] = useState('10000000');
  const available = metrics?.subsidy?.available;
  const empty = available !== undefined && BigInt(available) === 0n;
  return (
    <Panel
      title="할인 예산"
      right={<span className={`badge ${empty ? 'bad' : 'good'}`}>{empty ? '소진' : '집행 가능'}</span>}
      note={
        <>
          예산이 소진되면 충전이 <code>SUBSIDY_EXHAUSTED</code>로 실패하고 사용자에게 “금일 판매가
          마감되었습니다”가 표시됩니다 — 현행의 판매 중단과 동일한 동작입니다.
        </>
      }
    >
      <div className="crow">
        <div className="stat" style={{ flex: '1 1 200px' }}>
          <div className="k">잔액</div>
          <div className={`v tnum ${empty ? 'bad' : ''}`}>{won(available)}</div>
          <div className="d">누적 사용 {won(metrics?.subsidy?.pulledTotal)}</div>
        </div>
        <div className="cfield" style={{ flex: '1 1 200px' }}>
          <span className="k">편성 금액</span>
          <input
            className="cinput mono"
            type="number"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>
        <button
          className="mini-btn primary"
          disabled={!!busy || !amount}
          onClick={() => call('fund', '/admin/subsidy/fund', { amount })}
        >
          {busy === 'fund' ? <span className="spin dark" /> : '예산 편성'}
        </button>
      </div>
    </Panel>
  );
}

function RegisterMerchant({ busy, call }: any) {
  const [addr, setAddr] = useState('');
  const [region, setRegion] = useState(11110);
  const [biz, setBiz] = useState(5100);
  return (
    <>
      <hr className="hr" />
      <div className="cnote mb">신규 가맹점 등록 (시연 1번 — 실명확인 목업)</div>
      <div className="cgrid">
        <Field label="정산 지갑 주소">
          <input className="cinput mono" placeholder="0x…" value={addr} onChange={(e) => setAddr(e.target.value)} />
        </Field>
        <Field label="지역 코드">
          <input className="cinput" type="number" value={region} onChange={(e) => setRegion(+e.target.value)} />
        </Field>
        <Field label="업종 코드">
          <input className="cinput" type="number" value={biz} onChange={(e) => setBiz(+e.target.value)} />
        </Field>
      </div>
      <button
        className="mini-btn primary"
        style={{ marginTop: 12 }}
        disabled={!!busy || !addr.startsWith('0x')}
        onClick={() =>
          call('register', '/admin/merchants', { address: addr, regionCode: region, businessCode: biz })
        }
      >
        {busy === 'register' ? <span className="spin dark" /> : '가맹점 등록'}
      </button>
    </>
  );
}

function ForceRecover({ snapshot, busy, call }: any) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('부정사용 회수');
  return (
    <>
      <hr className="hr" />
      <div className="cnote mb">강제 회수 — 동결 후 forceTransfer</div>
      <div className="cgrid">
        <Field label="회수 대상">
          <select className="cinput" value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="">선택</option>
            {snapshot.map((s: any) => (
              <option key={s.id} value={s.gov}>
                {s.name} — {shortAddr(s.gov)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="회수처">
          <select className="cinput" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">선택</option>
            {snapshot
              .filter((s: any) => s.role === 'merchant')
              .map((s: any) => (
                <option key={s.id} value={s.gov}>
                  {s.name} — {shortAddr(s.gov)}
                </option>
              ))}
          </select>
        </Field>
        <Field label="금액">
          <input className="cinput" type="number" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="사유 (이벤트에 기록)">
          <input className="cinput" value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
      <button
        className="mini-btn danger"
        style={{ marginTop: 12 }}
        disabled={!!busy || !from || !to || !amount}
        onClick={() => call('recover', '/admin/force-recover', { from, to, amount, reason })}
      >
        {busy === 'recover' ? <span className="spin dark" /> : '동결 후 강제 회수'}
      </button>
    </>
  );
}

function Onramp({ snapshot, busy, call }: any) {
  const [addr, setAddr] = useState('');
  const [amt, setAmt] = useState('1000000');
  return (
    <Panel title="온램프 목업 — 은행 입금 대체" note="개인 지갑에 원화 스테이블코인을 발행합니다.">
      <div className="cgrid">
        <Field label="대상 개인 지갑">
          <select className="cinput" value={addr} onChange={(e) => setAddr(e.target.value)}>
            <option value="">선택</option>
            {snapshot.map((s: any) => (
              <option key={s.id} value={s.personal}>
                {s.name} — {shortAddr(s.personal)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="금액">
          <input className="cinput" type="number" value={amt} onChange={(e) => setAmt(e.target.value)} />
        </Field>
      </div>
      <button
        className="mini-btn primary"
        style={{ marginTop: 12 }}
        disabled={!!busy || !addr}
        onClick={() => call('onramp', '/admin/onramp', { address: addr, amount: amt })}
      >
        {busy === 'onramp' ? <span className="spin dark" /> : 'mKRW 발행'}
      </button>
    </Panel>
  );
}

// ─── 정책 차단 ─────────────────────────────────────────────────────

function Policy() {
  const demo = usePoll<any>(() => api('/admin/policy-demo'), 0, []);
  const d = demo.data;

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>정책 차단</h3>
        <p>기획서 §5.1 위반 시나리오를 실제 체인에 시뮬레이션합니다</p>
        <div className="head-actions">
          <button className="mini-btn" onClick={() => void demo.refresh()}>
            다시 실행
          </button>
        </div>
      </div>

      <Panel
        title="시나리오 결과"
        right={d && <span className={`badge ${d.allPass ? 'good' : 'bad'}`}>{d.allPass ? '전건 통과' : '실패 항목 있음'}</span>}
        note="퍼블릭 체인에서 지역화폐 정책을 무력화하는 시나리오들입니다. 전송 훅이 컨트랙트 레벨에서 막으므로, 백엔드를 우회해 직접 트랜잭션을 제출해도 차단됩니다."
        flush
      >
        {!d && <div className="arow empty">실행 중…</div>}
        {d && (
          <div className="tablescroll">
            <table className="ctable">
              <thead>
                <tr>
                  <th>시나리오</th>
                  <th>결과</th>
                  <th>리버트 사유</th>
                </tr>
              </thead>
              <tbody>
                {d.results.map((r: any) => (
                  <tr key={r.id}>
                    <td>{r.label}</td>
                    <td>
                      <Pill tone={r.pass ? 'on' : 'off'}>
                        {r.blocked ? '차단됨' : '허용됨'} {r.pass ? '✓' : '✗'}
                      </Pill>
                    </td>
                    <td className="mono cnote">{r.reason ?? '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="cnote">
        나머지 시나리오(동결 계정·미가맹 업소·깡 경로)는 Foundry 정책 테스트 18건으로 검증됩니다 —{' '}
        <code>pnpm contracts:test</code>
      </div>
    </section>
  );
}

// ─── 비용 리포트 ───────────────────────────────────────────────────

function Report() {
  const [merchants, setMerchants] = useState(5000);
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
        <h3>비용 리포트</h3>
        <p>현행 대비 온체인 비용 · 측정 가스 기반</p>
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
          <input type="range" min={100} max={50000} step={100} value={merchants}
            onChange={(e) => setMerchants(+e.target.value)} />
        </label>
        <label>
          연간 정산일: {days}
          <input type="range" min={12} max={365} value={days} onChange={(e) => setDays(+e.target.value)} />
        </label>
        <label>
          연간 충전 건수: {charges.toLocaleString()}
          <input type="range" min={10000} max={10_000_000} step={10000} value={charges}
            onChange={(e) => setCharges(+e.target.value)} />
        </label>
        {d && (
          <div className="savings">
            <span className="s">연간 절감액 ({d.annualModel.savingPct}%)</span>
            <b className="tnum">{won(d.annualModel.savingKrw)}</b>
          </div>
        )}
      </div>

      {d && (
        <div style={{ marginTop: 16 }}>
          <Panel title="가정값" note={d.assumptions.note}>
            <div className="stat-row" style={{ marginBottom: 0 }}>
              <Stat label="가스 가격" value={`${d.assumptions.gasPriceGwei} gwei`} />
              <Stat label="ETH/KRW" value={num(d.assumptions.ethKrw)} />
              <Stat label="오픈뱅킹" value={`${d.assumptions.openBankingFeeKrw}원`} />
              <Stat label="펌뱅킹" value={`${d.assumptions.firmBankingFeeKrw}원`} />
            </div>
          </Panel>
        </div>
      )}
    </section>
  );
}
