import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ConsoleShell, Panel, Stat, Pill, Ic, ExplorerLink,
  api, apiList, idem, embedded, getToken, pinnedRole,
  GATE_EXPIRED_EVENT, listPersonas, login, restoreSession, signOutDemo,
  usePoll, useSSE, useToasts,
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
 * 화면 하나에 "무엇이 일어났는가", "은닉된 거래를 감사자는 어떻게
 * 보는가", "명부·예산을 어떻게 통제하는가", "현행 대비 비용이 얼마인가"를
 * 차례로 놓았다. 설계 문서의 12개 화면 밖에 있는 운영 도구다.
 */

type Tab = 'dash' | 'logs' | 'audit' | 'members' | 'report';

export function AdminApp() {
  const [me, setMe] = useState<Persona | null>(null);
  const [booting, setBooting] = useState(true);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState<Tab>('dash');
  const { toasts, push, dismiss } = useToasts();

  /**
   * 운영자 페르소나는 고르지 않는다.
   *
   * 시드는 운영자를 하나만 만들고(`조폐공사 운영자`, scripts/seed.ts) 콘솔에서
   * 새로 만들 길도 없다. 고를 것이 하나뿐인 목록은 선택이 아니라 절차라서,
   * 게이트를 이미 지난 사람에게 문을 한 번 더 세우는 셈이었다. 그래서 세션이
   * 없으면 그 하나로 바로 로그인한다.
   *
   * 사용자·가맹점 앱은 그대로 고르게 둔다 — 거기서는 누구로 들어가느냐가
   * 시연의 내용 자체다.
   */
  useEffect(() => {
    let alive = true;
    (async () => {
      const restored = await restoreSession();
      if (restored?.role === 'admin') return restored;
      const admin = (await listPersonas()).find((p) => p.role === 'admin');
      if (!admin) throw new Error('운영자 계정이 없습니다 — pnpm demo:seed를 먼저 돌리십시오');
      await login(admin.slug);
      return admin;
    })()
      .then((p) => alive && setMe(p))
      .catch((e) => alive && setErr(e.message))
      .finally(() => alive && setBooting(false));
    return () => {
      alive = false;
    };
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
    { id: 'report', label: '비용 리포트', icon: 'chart' },
  ];

  /**
   * 페르소나를 고르지 않으므로 '페르소나 로그아웃'은 갈 곳이 없다 — 지우고 나면
   * 곧바로 같은 계정으로 다시 들어올 뿐이다. 여기서 로그아웃은 데모에서 나가는
   * 것을 뜻한다. App.tsx가 이 이벤트만 듣고 게이트 화면으로 되돌린다.
   */
  const exitDemo = () => {
    signOutDemo();
    window.dispatchEvent(new Event(GATE_EXPIRED_EVENT));
  };

  const shell = (children: ReactNode) => (
    <ConsoleShell
      nav={nav}
      active={tab}
      onNav={(t) => setTab(t as Tab)}
      toasts={toasts}
      onDismissToast={dismiss}
      onExit={exitDemo}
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
          <span className="cnote"> ({err || '알 수 없는 오류'})</span>
        </p>
      </div>,
    );
  }

  return shell(
    <>
      {/* usePoll은 실패해도 직전 값을 들고 있다. 알리지 않으면 낡은 표를 지금
          상태로 착각하게 되므로, 새로 읽지 못하고 있다는 사실을 먼저 말한다.
          한 번도 읽지 못했을 때는 말하지 않는다 — 자동 로그인이 끝나기 전의 첫
          폴링은 권한이 없어 반드시 실패하고, 그 실패는 사용자가 할 일이 없다 */}
      {snapshot.data && snapshot.error && (
        <div className="banner warn" style={{ margin: '0 0 16px' }}>
          <Ic n="warn" className="ic sm" />
          <p>
            계정 현황을 새로 읽지 못했습니다 — 아래 표는 마지막으로 읽은 값입니다.
            <span className="cnote"> ({snapshot.error.message})</span>
          </p>
        </div>
      )}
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
const PAGE_SIZE = 25;

/** 풀 트랜잭션의 종류 — 우리 큐가 낸 것과 구분해 적는다 */
const POOL_TX: Record<string, string> = {
  shield: '예치',
  send: '은닉 전송',
  unshield: '인출',
};

const stamp = (at: string) =>
  new Date(at).toLocaleString('ko-KR', {
    month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });

/** transition()은 여러 출발 상태를 '|'로 이어 붙인다 (spec §8.4) */
const statusPath = (from: string | null) =>
  (from ?? '').split('|').map((f) => VALUE_LABEL[f] ?? f).join(' · ');

/** 첫 전이부터 마지막 전이까지 걸린 시간 — 어느 단계가 오래 걸렸는지 짐작하게 한다 */
function took(from: string, to: string): string | null {
  const ms = +new Date(to) - +new Date(from);
  if (!Number.isFinite(ms) || ms < 1000) return null;
  const sec = Math.round(ms / 1000);
  return sec < 60 ? `${sec}초` : `${Math.floor(sec / 60)}분 ${sec % 60}초`;
}

function EventTable() {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  // 펼쳐 둔 줄. 페이지를 넘기면 접힌 상태로 돌아간다
  const [open, setOpen] = useState<Set<string>>(new Set());

  const load = async (target: number) => {
    setBusy(true);
    try {
      const r = await apiList<any>(`/admin/events?limit=${PAGE_SIZE}&offset=${target * PAGE_SIZE}`);
      setTotal(r.total);
      setRows(r.items);
      setPage(target);
      setOpen(new Set());
    } finally {
      setBusy(false);
    }
  };

  // 페이지가 바뀔 때만 읽는다. 스스로 흐르지 않는 표다.
  useEffect(() => {
    void load(0);
  }, []);

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const first = total === 0 ? 0 : page * PAGE_SIZE + 1;
  const last = Math.min(total, page * PAGE_SIZE + rows.length);

  return (
    <Panel
      title="시스템 이벤트 이력"
      right={
        <button className="mini-btn" disabled={busy} onClick={() => void load(page)}>
          {busy ? '불러오는 중…' : '새로고침'}
        </button>
      }
      note="지금까지 일어난 모든 사용자의 일입니다. 한 건이 거치는 상태 전이는 한 줄로 접혀 있고, 단계 수를 누르면 낱낱이 펼쳐집니다."
    >
      <div className="cnote" style={{ marginBottom: 10 }}>
        전체 {num(total)}건 중 {num(first)}–{num(last)}번째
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
            {rows.map((e) => {
              const expanded = open.has(e.id);
              return (
                <Fragment key={e.id}>
                  <tr>
                    <td className="cnote" style={{ whiteSpace: 'nowrap' }}>
                      {stamp(e.at)}
                    </td>
                    <td>{VALUE_LABEL[e.entity] ?? e.entity}</td>
                    <td className="cnote">
                      {statusPath(e.from)}
                      {e.from ? ' → ' : ''}
                      <b style={{ color: 'var(--p-text)' }}>{VALUE_LABEL[e.to] ?? e.to}</b>
                      {e.failureCode ? <span className="stag no" style={{ marginLeft: 6 }}>{e.failureCode}</span> : null}
                      {e.steps > 1 && (
                        <button
                          className="steps"
                          aria-expanded={expanded}
                          onClick={() =>
                            setOpen((prev) => {
                              const next = new Set(prev);
                              if (!next.delete(e.id)) next.add(e.id);
                              return next;
                            })
                          }
                        >
                          <Ic n={expanded ? 'chevronDown' : 'chevron'} className="ic sm" />
                          {e.steps}단계
                          {took(e.startedAt, e.at) && <span> · {took(e.startedAt, e.at)}</span>}
                        </button>
                      )}
                    </td>
                    <td>
                      {e.actor ?? '-'}
                      {e.party ? <span className="cnote"> → {e.party}</span> : null}
                    </td>
                    <td className="tnum" style={{ textAlign: 'right' }}>{e.amount ? won(e.amount) : '-'}</td>
                    <td className="txcell">
                      {e.tx ? (
                        <>
                          <ExplorerLink href={e.tx.explorer}>
                            {shortAddr(e.tx.hash)}
                            {e.tx.blockNumber ? <span className="cnote"> · #{e.tx.blockNumber}</span> : null}
                          </ExplorerLink>
                          {/* 우리 큐가 낸 것과 PB가 풀에 낸 것은 성격이 다르다.
                              후자는 열어도 당사자·금액이 보이지 않으므로 미리 알린다 */}
                          {e.tx.pool && <span className="cnote"> · 풀 {POOL_TX[e.tx.pool] ?? e.tx.pool}</span>}
                        </>
                      ) : (
                        <span className="cnote">—</span>
                      )}
                    </td>
                  </tr>
                  {expanded &&
                    e.timeline.map((step: any, i: number) => (
                      <tr key={`${e.id}-${i}`} className="substep">
                        <td className="cnote" style={{ whiteSpace: 'nowrap' }}>{stamp(step.at)}</td>
                        <td />
                        <td className="cnote">
                          {statusPath(step.from)}
                          {step.from ? ' → ' : ''}
                          {VALUE_LABEL[step.to] ?? step.to}
                        </td>
                        <td />
                        <td />
                        <td className="txcell">
                          {step.tx ? (
                            <ExplorerLink href={step.tx.explorer}>
                              {shortAddr(step.tx.hash)}
                              {step.tx.blockNumber ? <span className="cnote"> · #{step.tx.blockNumber}</span> : null}
                            </ExplorerLink>
                          ) : (
                            <span className="cnote">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                </Fragment>
              );
            })}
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
      <div className="pager">
        <button className="mini-btn" disabled={busy || page === 0} onClick={() => void load(0)}>
          처음
        </button>
        <button className="mini-btn" disabled={busy || page === 0} onClick={() => void load(page - 1)}>
          <Ic n="back" className="ic sm" />
          이전
        </button>
        <span className="cnote">
          {num(page + 1)} / {num(pages)} 페이지
        </span>
        <button className="mini-btn" disabled={busy || page + 1 >= pages} onClick={() => void load(page + 1)}>
          다음
          <Ic n="chevron" className="ic sm" />
        </button>
        <button className="mini-btn" disabled={busy || page + 1 >= pages} onClick={() => void load(pages - 1)}>
          마지막
        </button>
      </div>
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
function Dash({ m, snapshot }: any) {
  if (!m) return <div className="cnote">불러오는 중…</div>;

  const pay = m.latency?.payment_preconfirm;

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>대시보드</h3>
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

      <Panel title="계정 현황" flush>
        <div className="tablescroll">
          <table className="ctable">
            <thead>
              <tr>
                <th>역할</th>
                <th>이름</th>
                <th>지갑</th>
                <th className="tnum">지갑 (상품권)</th>
                <th className="tnum">정산 (원화 스테이블코인)</th>
                <th className="tnum">지갑 (원화 스테이블코인)</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.map((s: any) => (
                <tr key={s.id}>
                  <td>
                    <span className="badge">{ROLE_LABEL[s.role] ?? s.role}</span>
                  </td>
                  <td>{s.name}</td>
                  <td className="mono">
                    <ExplorerLink href={s.explorerGov}>{shortAddr(s.gov)}</ExplorerLink>
                  </td>
                  <td className="tnum">{amt(s.shieldedLct)}</td>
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

/** 읽지 못한 값은 0이 아니라 '모름'이다 — 0으로 그리면 잔액이 비었다고 읽힌다 */
const amt = (v: string | null | undefined) => (v == null ? '—' : num(v));

const ROLE_LABEL: Record<string, string> = {
  user: '사용자',
  merchant: '가맹점',
  admin: '운영자',
};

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

const AUDIT_KIND: Record<string, string> = {
  shield: '예치',
  send: '은닉 전송',
  unshield: '인출',
  change: '거스름',
};

/**
 * 보낸 사람과 받는 사람이 같은 전송은 결제가 아니라 거스름 노트다.
 *
 * 풀은 노트 단위로 움직인다. 50,000짜리 노트에서 40,000을 보내면 10,000이
 * 자기에게 돌아오고, PB 인덱서는 그것도 transfer로 적는다. 그대로 두면
 * '이서연 → 이서연 200,000원'이 결제처럼 읽혀 건수와 금액이 함께 부풀었다.
 * (프로덕션 33건 중 7건이 이것이었다.)
 */
const isChange = (e: any) =>
  e.kind === 'send' && e.from && e.to && e.from.toLowerCase() === e.to.toLowerCase();
const kindOf = (e: any) => (isChange(e) ? 'change' : e.kind);

/** 바깥(블록 익스플로러)에서 그 사건이 어떻게 보이는지 */
const PUBLIC_VIEW: Record<
  string,
  { tone: 'on' | 'warn'; label: string; detail: string }
> = {
  // 링크는 셋 다 릴레이어가 풀에 낸 트랜잭션이다. 예치만 설명이 한 겹 더 필요하다:
  // 그 트랜잭션에는 릴레이어만 찍히고, 예치자는 직전 블록의 '지갑 → 릴레이어'
  // 전송에서 같은 금액으로 드러난다. '지갑 → 풀'이라고 적으면 링크를 열었을 때
  // 기대한 주소가 없어 설명과 화면이 어긋난다.
  shield: {
    tone: 'warn', label: '공개',
    detail: '릴레이어 → 풀 · 금액이 공개되고, 직전 전송으로 예치자까지 이어집니다',
  },
  unshield: { tone: 'warn', label: '공개', detail: '풀 → 지갑 · 받는 주소와 금액이 그대로 보입니다' },
  send: { tone: 'on', label: '비공개', detail: '풀 컨트랙트 호출만 보이고 당사자·금액은 가려집니다' },
  change: { tone: 'on', label: '비공개', detail: '풀 내부에서 노트를 쪼갠 흔적입니다 — 결제가 아닙니다' },
};

/**
 * 감사 로그 — 운영자 콘솔에 들어온 사람이면 연다.
 *
 * 한 사건을 한 줄에 두고, 감사자에게 보이는 것과 바깥에 보이는 것을 나란히 세운다.
 * 예전에는 두 칸으로 나뉘어 있어 같은 사건을 눈으로 짝지어야 했고, 오른쪽 칸은
 * 트랜잭션 해시 자리에 PB 내부 식별자(pb:audit:…)를 해시처럼 그리고 있었다.
 *
 * '은닉 전송은 온체인 트랜잭션이 없다'는 설명도 걷어냈다. Mock에서는 사실이지만
 * PB에서는 릴레이어가 풀 컨트랙트를 실제로 호출한다 — 없는 것은 트랜잭션이 아니라
 * 그 안에 담긴 당사자와 금액이다. 링크를 열어 직접 확인할 수 있게 했다.
 */
function Audit({ push }: any) {
  const [target, setTarget] = useState('');
  const [kind, setKind] = useState('all');
  const [exposure, setExposure] = useState('all');
  const entries = usePoll<any[]>(
    () => api(`/admin/audit${target ? `?target=${target}` : ''}`),
    0,
    [target],
  );
  const reads = usePoll<any[]>(() => api('/admin/audit/reads'), 0, []);
  const all = entries.data ?? [];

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
  // 결제 건수에는 거스름을 넣지 않는다 — 그것이 애초에 부풀던 자리다
  const hidden = all.filter((e) => e.kind === 'send' && !isChange(e)).length;
  const changes = all.filter(isChange).length;

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>감사 로그</h3>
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
        </div>
      </div>

      <Panel
        title="거래 열람"
        note={
          `은닉 전송 ${hidden}건은 감사자에게만 평문으로 보입니다. 바깥에서는 같은 트랜잭션이 풀 컨트랙트 호출로만 보입니다.`
          + (changes ? ` 거스름 ${changes}건은 노트를 쪼갠 흔적이라 결제가 아닙니다.` : '')
        }
        right={
          <div className="filterbar">
            <Seg
              value={kind}
              onChange={setKind}
              options={[
                { v: 'all', label: '전체' },
                { v: 'shield', label: '예치' },
                { v: 'send', label: '은닉 전송' },
                { v: 'unshield', label: '인출' },
                { v: 'change', label: '거스름' },
              ]}
            />
            <Seg
              value={exposure}
              onChange={setExposure}
              options={[
                { v: 'all', label: '노출 전체' },
                { v: 'public', label: '공개' },
                { v: 'private', label: '비공개' },
              ]}
            />
          </div>
        }
      >
        <div className="tablescroll">
          <table className="ctable audit-table">
            <thead>
              <tr>
                <th>시각</th>
                <th>유형</th>
                <th>당사자 — 감사자에게 보이는 것</th>
                <th className="tnum">금액</th>
                <th>바깥에서 보이는 것</th>
                <th>트랜잭션</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 100).map((e) => {
                const k = kindOf(e);
                const pub = PUBLIC_VIEW[k] ?? PUBLIC_VIEW.send!;
                return (
                  <tr key={e.ref}>
                    <td className="cnote nowrap">{stamp(e.at)}</td>
                    <td>
                      <Pill tone={k === 'change' ? 'off' : 'info'}>{AUDIT_KIND[k] ?? k}</Pill>
                    </td>
                    <td>
                      <span className="flowcell">
                        <span>{e.fromName ?? shortAddr(e.from) ?? '—'}</span>
                        <Ic n="chevron" className="ic sm" />
                        <span>{e.toName ?? shortAddr(e.to) ?? '—'}</span>
                      </span>
                    </td>
                    <td className="tnum">{won(e.amount)}</td>
                    <td>
                      <Pill tone={pub.tone}>{pub.label}</Pill>
                      <span className="cnote"> {pub.detail}</span>
                    </td>
                    <td className="mono nowrap">
                      {e.tx ? (
                        <ExplorerLink href={e.tx.explorer}>{shortAddr(e.tx.hash)}</ExplorerLink>
                      ) : (
                        <span className="cnote">—</span>
                      )}
                    </td>
                  </tr>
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

/** 표 위에 붙는 작은 세그먼트 필터 */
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

// ─── 회원 · 가맹점 ─────────────────────────────────────────────────

const MERCHANT_STATUS = ['미등록', '정상', '일시중지', '해지'];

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
      </div>

      <Subsidy metrics={metrics} busy={busy} call={call} />

      <Panel
        title="사용자 명부 — 실명확인(KYC)"
        note="실명확인이 풀린 지갑은 상품권을 받을 수도, 쓸 수도 없습니다."
      >
        <div className="tablescroll">
          <table className="ctable">
            <thead>
              <tr>
                <th>이름</th>
                <th>지갑</th>
                <th className="tnum">지갑 (상품권)</th>
                <th>실명확인</th>
                <th style={{ textAlign: 'right' }}>관리</th>
              </tr>
            </thead>
            <tbody>
              {users.map((s: any) => (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td className="mono">{shortAddr(s.gov)}</td>
                  <td className="tnum">{amt(s.shieldedLct)}</td>
                  <td>
                    <Pill tone={s.kycValid ? 'on' : 'off'}>{s.kycValid ? '확인됨' : '미확인'}</Pill>
                  </td>
                  {/* 계정을 새로 만드는 자리는 없앴지만, 이미 있는 계정을 멈추고
                      다시 여는 것은 운영자의 일이라 한 버튼으로 남긴다 */}
                  <td className="acts">
                    <button
                      className={`mini-btn ${s.kycValid ? 'danger' : 'primary'}`}
                      disabled={!!busy}
                      onClick={() =>
                        call(
                          s.id + 'k',
                          '/admin/kyc',
                          s.kycValid ? { address: s.gov, revoke: true } : { address: s.gov },
                        )
                      }
                    >
                      {busy === s.id + 'k' ? (
                        <span className="spin dark" />
                      ) : s.kycValid ? (
                        '해제'
                      ) : (
                        '재등록'
                      )}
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
        note="일시중지·해지된 가맹점은 결제를 받을 수 없고 정산도 막힙니다."
      >
        <div className="tablescroll">
          <table className="ctable">
            <thead>
              <tr>
                <th>이름</th>
                <th>정산 지갑</th>
                <th className="tnum">미정산 (상품권)</th>
                <th>상태</th>
                <th style={{ textAlign: 'right' }}>상태 변경</th>
              </tr>
            </thead>
            <tbody>
              {merchants.map((s: any) => (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td className="mono">{shortAddr(s.gov)}</td>
                  <td className="tnum">
                    {s.shieldedLct == null ? '—' : num(BigInt(s.shieldedLct) + BigInt(s.openLct))}
                  </td>
                  <td>
                    <Pill tone={s.merchantStatus === 1 ? 'on' : s.merchantStatus === 2 ? 'warn' : 'off'}>
                      {MERCHANT_STATUS[s.merchantStatus ?? 0]}
                    </Pill>
                  </td>
                  <td className="acts">
                    {[1, 2, 3].map((st) => (
                      <button
                        key={st}
                        className={`mini-btn ${st === 1 ? 'primary' : st === 3 ? 'danger' : ''}`}
                        disabled={!!busy || s.merchantStatus === st}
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
      </Panel>

      <Panel
        title="계정 상태"
        note="동결된 지갑은 상품권을 보내지도 받지도 못합니다. 해제하면 즉시 다시 쓸 수 있습니다."
      >
        <div className="tablescroll">
          <table className="ctable">
            <thead>
              <tr>
                <th>역할</th>
                <th>이름</th>
                <th>지갑</th>
                <th>상태</th>
                <th style={{ textAlign: 'right' }}>관리</th>
              </tr>
            </thead>
            <tbody>
              {snapshot
                .filter((s: any) => s.role !== 'admin')
                .map((s: any) => (
                  <tr key={s.id}>
                    <td>
                      <span className="badge">{ROLE_LABEL[s.role] ?? s.role}</span>
                    </td>
                    <td>{s.name}</td>
                    <td className="mono">{shortAddr(s.gov)}</td>
                    <td>
                      <Pill tone={s.frozen ? 'off' : 'on'}>{s.frozen ? '동결됨' : '정상'}</Pill>
                    </td>
                    {/* 동결은 되돌릴 수 있어야 한다 — 상태만 보이고 푸는 길이 없으면
                        운영자는 막다른 곳에 선다. 지금 상태의 반대 동작 하나만 세운다 */}
                    <td className="acts">
                      <button
                        className={`mini-btn ${s.frozen ? 'primary' : 'danger'}`}
                        disabled={!!busy}
                        onClick={() =>
                          call(s.id + 'f', '/admin/freeze', { address: s.gov, on: !s.frozen })
                        }
                      >
                        {busy === s.id + 'f' ? (
                          <span className="spin dark" />
                        ) : s.frozen ? (
                          '동결 해제'
                        ) : (
                          '동결'
                        )}
                      </button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </Panel>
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
      note="예산이 소진되면 충전이 실패하고 사용자에게 “금일 판매가 마감되었습니다”가 표시됩니다."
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

// ─── 비용 리포트 ───────────────────────────────────────────────────

function Report() {
  const [merchants, setMerchants] = useState(500000);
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
          <input type="range" min={100} max={500000} step={100} value={merchants}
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

    </section>
  );
}
