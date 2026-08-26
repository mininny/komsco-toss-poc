import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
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

type Tab = 'dash' | 'audit' | 'report';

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
              {VOLUME_ROWS.map(([k, label]) => (
                <tr key={k}>
                  <td>{label}</td>
                  <td className="tnum">{num(m.volume[k] ?? 0)}건</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </section>
  );
}

/**
 * The activity rows, in reading order — who did what, named by the party who
 * did it rather than by the table the count came from.
 *
 * 정산 and 출금 are one row. A merchant payout writes a redemption *and* a
 * withdrawal for a single movement of money (domain/admin.ts), so listing both
 * invited the reader to add them and double what actually moved. The count is
 * taken on the withdrawal — the leg that left the merchant's wallet.
 */
const VOLUME_ROWS: [string, string][] = [
  ['charges', '사용자 상품권 충전'],
  ['payments', '결제'],
  ['withdrawals', '가맹점 정산(출금)'],
  ['cancels_completed', '환불 완료'],
  ['cancels_failed', '환불 실패·거절'],
  ['cancels_pending', '환불 승인 대기'],
];

// ─── Audit log ─────────────────────────────────────────────────────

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

/**
 * What the table lists: payments, and nothing else.
 *
 * A pool transfer between two parties *is* the payment — charge (예치) and
 * payout (인출) are the money entering and leaving the pool around it, and
 * change is an artefact of how notes are spent. Auditing is about who paid whom
 * and how much, so those three no longer earn a row.
 */
const isPayment = (e: any) => e.kind === 'send' && !isChange(e);

/** A row built by summing notes — the ref is ours, not PB's */
const isSummed = (e: any) => typeof e.ref === 'string' && e.ref.startsWith('chak:op:');

/**
 * Who paid whom. Both sides of a payment sit inside the pool, so neither needs
 * a wallet named beside it — the row is about the two people.
 */
function parties(e: any): [string, string] {
  const name = (addr: string | null, nm: string | null) => nm ?? shortAddr(addr) ?? '—';
  return [name(e.from, e.fromName), name(e.to, e.toName)];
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
 * Every row is a payment (isPayment), so the type and exposure filters went
 * with the rows they sorted: one axis had a single value left, the other split
 * the table into everything and nothing.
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

  const rows = useMemo(() => all.filter(isPayment), [all]);
  // A narrower target shrinks the page count. Standing on page 3 when the
  // result has one page would render blank, so clamp into range on every render
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const at = Math.min(page, pages - 1);
  const shown = rows.slice(at * PAGE_SIZE, at * PAGE_SIZE + PAGE_SIZE);
  const first = rows.length ? at * PAGE_SIZE + 1 : 0;
  const last = at * PAGE_SIZE + shown.length;

  const goPage = (n: number) => {
    setPage(n);
    setOpen(new Set());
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

      <Panel title="거래 열람">
        {!!rows.length && (
          <div className="cnote" style={{ marginBottom: 10 }}>
            전체 {num(rows.length)}건 중 {num(first)}–{num(last)}번째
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
                const [payer, payee] = parties(e);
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
                        <Pill tone="info">결제</Pill>
                      </td>
                      <td>
                        <span className="flowcell">
                          <span>{payer}</span>
                          <Ic n="chevron" className="ic sm" />
                          <span>{payee}</span>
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
                            <Detail k="보낸 곳" v={e.from} name={e.fromName} />
                            <Detail k="받는 곳" v={e.to} name={e.toName} />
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
