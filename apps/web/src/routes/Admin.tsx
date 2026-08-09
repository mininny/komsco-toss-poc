import { useEffect, useState } from 'react';
import {
  AppShell, Card, Stat, PersonaPicker, Toasts, Field, ExplorerLink,
  api, clearAuth, getToken, restoreSession, usePoll, useSSE, useToasts,
  won, num, shortAddr, type Persona,
} from '@chak/ui';
import { RoleSwitch } from '../RoleSwitch.tsx';

type Tab = 'overview' | 'audit' | 'registry' | 'policy' | 'report';

export function AdminApp() {
  const [me, setMe] = useState<Persona | null>(null);
  const [booting, setBooting] = useState(true);
  const [tab, setTab] = useState<Tab>('overview');
  const { toasts, push } = useToasts();

  useEffect(() => {
    restoreSession()
      .then((p) => p?.role === 'admin' && setMe(p))
      .finally(() => setBooting(false));
  }, []);

  const metrics = usePoll<any>(() => api('/admin/metrics'), 3000, [me?.id]);
  const snapshot = usePoll<any[]>(() => api('/admin/snapshot'), 5000, [me?.id]);
  const [events, setEvents] = useState<any[]>([]);

  useSSE(
    '/admin/feed',
    (type, d) => {
      setEvents((e) => [{ type, d, at: new Date() }, ...e].slice(0, 60));
      void metrics.refresh();
    },
    !!me && !!getToken(),
  );

  if (booting) {
    return (
      <AppShell title="운영자 콘솔" wide right={<RoleSwitch active="admin" />}>
        <div className="muted">불러오는 중…</div>
      </AppShell>
    );
  }

  if (!me) {
    return (
      <AppShell title="운영자 콘솔" wide right={<RoleSwitch active="admin" />}>
        <div style={{ maxWidth: 460, margin: '0 auto' }}>
          <Card>
            <PersonaPicker role="admin" title="운영자 콘솔" onPicked={setMe} />
          </Card>
        </div>
      </AppShell>
    );
  }

  const m = metrics.data;

  return (
    <>
      <Toasts toasts={toasts} />
      <AppShell
        title="조폐공사 운영자 콘솔"
        subtitle="지역사랑상품권 토큰화 PoC"
        wide
        nav={[
          { id: 'overview', label: '개요' },
          { id: 'audit', label: '감사 뷰' },
          { id: 'registry', label: '명부·예산' },
          { id: 'policy', label: '정책 차단' },
          { id: 'report', label: '리포트' },
        ]}
        active={tab}
        onNav={(t) => setTab(t as Tab)}
        right={<RoleSwitch active="admin" />}
        onExit={() => {
          clearAuth();
          setMe(null);
        }}
        exitLabel="로그아웃"
      >
        {tab === 'overview' && <Overview m={m} snapshot={snapshot.data ?? []} events={events} />}
        {tab === 'audit' && <Audit push={push} />}
        {tab === 'registry' && (
          <Registry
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
      </AppShell>
    </>
  );
}

// ─── 개요 · 담보 불변식 게이지 ──────────────────────────────────────

function Overview({ m, snapshot, events }: any) {
  if (!m) return <div className="muted">불러오는 중…</div>;
  const ok = m.collateral.ok;

  return (
    <div className="col" style={{ gap: 14 }}>
      {/* I1 — 대사 업무 소멸 가설의 온체인 증거물 */}
      <div className={`gauge ${ok ? 'ok' : 'bad'}`}>
        <div className="row">
          <div>
            <div className="stat-label">담보 불변식 I1 — 금고 스테이블코인 == 지역화폐 발행량</div>
            <div style={{ fontSize: 30, fontWeight: 800, marginTop: 6 }}>
              {won(m.collateral.exchangeMkrw)}{' '}
              <span className="muted" style={{ fontSize: 20 }}>==</span>{' '}
              {won(m.collateral.lctTotalSupply)}
            </div>
            <div className="stat-sub">
              차이 {num(m.collateral.delta)} — 장부가 하나뿐이라 불일치가 발생할 수 있는 상태 자체가
              없습니다
            </div>
          </div>
          <span className={`badge ${ok ? 'ok' : 'err'}`} style={{ fontSize: 14, padding: '8px 14px' }}>
            {ok ? '정상' : '불일치'}
          </span>
        </div>
      </div>

      <div className="grid c4">
        <Stat
          label="I3 · 풀 보유 == 은닉 잔액 합"
          value={m.pool.ok ? '정상' : '불일치'}
          tone={m.pool.ok ? 'ok' : 'err'}
          sub={`${num(m.pool.holdings)} / ${num(m.pool.totalShielded)}`}
        />
        <Stat
          label="할인 예산 잔액"
          value={won(m.subsidy.available)}
          sub={`누적 사용 ${won(m.subsidy.pulledTotal)}`}
          tone={BigInt(m.subsidy.available) === 0n ? 'err' : undefined}
        />
        <Stat
          label="결제 승인 지연 (p50)"
          value={m.latency?.payment_preconfirm ? `${m.latency.payment_preconfirm.p50}ms` : '-'}
          sub={
            m.latency?.payment_preconfirm
              ? `p95 ${m.latency.payment_preconfirm.p95}ms · 목표 <1000ms`
              : '표본 없음'
          }
          tone={m.latency?.payment_preconfirm?.p50 < 1000 ? 'ok' : undefined}
        />
        <Stat
          label="정산 지연 (p50)"
          value={m.latency?.redemption ? `${(m.latency.redemption.p50 / 1000).toFixed(1)}s` : '-'}
          sub="현행 D+1~2 (연휴 4~5영업일)"
          tone="ok"
        />
      </div>

      <div className="grid c2">
        <Card title="거래량">
          <div className="grid c3" style={{ gap: 8 }}>
            {Object.entries(m.volume).map(([k, v]) => (
              <div key={k} className="item">
                <div className="tiny muted">{k}</div>
                <div style={{ fontSize: 18, fontWeight: 700 }}>{String(v)}</div>
              </div>
            ))}
          </div>
        </Card>

        <Card title="가스 사용량 (측정값)">
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>연산</th>
                  <th>건수</th>
                  <th>평균 gas</th>
                </tr>
              </thead>
              <tbody>
                {m.gas.map((g: any) => (
                  <tr key={g.label}>
                    <td>{g.label}</td>
                    <td>{g.n}</td>
                    <td className="mono">{num(g.avgGasUsed)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>

      <Card title="계정 현황">
        <div className="scroll-x">
          <table>
            <thead>
              <tr>
                <th>역할</th>
                <th>이름</th>
                <th>지자체/정산 지갑</th>
                <th className="right">은닉 LCT</th>
                <th className="right">공개 LCT</th>
                <th className="right">정산 mKRW</th>
                <th className="right">개인 mKRW</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.map((s: any) => (
                <tr key={s.id}>
                  <td>
                    <span className="badge">{s.role}</span>
                  </td>
                  <td>{s.name}</td>
                  <td className="mono tiny">
                    <ExplorerLink href={s.explorerGov}>{shortAddr(s.gov)}</ExplorerLink>
                  </td>
                  <td className="right">{num(s.shieldedLct)}</td>
                  <td className="right">{num(s.openLct)}</td>
                  <td className="right">{num(s.mkrwGov)}</td>
                  <td className="right">{num(s.mkrwPersonal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="실시간 이벤트">
        <div className="list" style={{ maxHeight: 260, overflowY: 'auto' }}>
          {events.map((e: any, i: number) => (
            <div key={i} className="item">
              <div className="row">
                <span className="badge brand">{e.type}</span>
                <span className="tiny muted">{e.at.toLocaleTimeString('ko-KR')}</span>
              </div>
              <div className="tiny mono muted mt">{JSON.stringify(e.d)}</div>
            </div>
          ))}
          {!events.length && <div className="muted small">이벤트 대기 중…</div>}
        </div>
      </Card>
    </div>
  );
}

// ─── 감사 뷰 ────────────────────────────────────────────────────────

function Audit({ push }: any) {
  const [target, setTarget] = useState('');
  const entries = usePoll<any[]>(
    () => api(`/admin/audit${target ? `?target=${target}` : ''}`),
    0,
    [target],
  );
  const reads = usePoll<any[]>(() => api('/admin/audit/reads'), 0, []);

  return (
    <div className="col" style={{ gap: 14 }}>
      <Card title="감사 뷰 — 은닉 거래를 평문으로 열람">
        <div className="small muted mb">
          결제는 프라이버시 풀 내부에서 처리되어 블록 익스플로러에 나타나지 않습니다. 등록된 감사자만
          아래와 같이 평문 수준으로 열람할 수 있으며, 모든 열람이 기록됩니다.
        </div>
        <div className="row" style={{ gap: 8 }}>
          <input
            className="input mono"
            placeholder="대상 주소 (비우면 전체)"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
          <button
            className="btn sm"
            onClick={() => {
              void entries.refresh();
              void reads.refresh();
              push('감사 열람이 기록되었습니다', 'ok');
            }}
          >
            조회
          </button>
        </div>
        <div className="scroll-x mt">
          <table>
            <thead>
              <tr>
                <th>종류</th>
                <th>보낸 쪽</th>
                <th>받는 쪽</th>
                <th className="right">금액</th>
                <th>시각</th>
              </tr>
            </thead>
            <tbody>
              {(entries.data ?? []).map((e: any) => (
                <tr key={e.ref}>
                  <td>
                    <span className={`badge ${e.kind === 'send' ? 'brand' : ''}`}>
                      {e.kind === 'send' ? '은닉 전송' : e.kind === 'shield' ? '예치' : '인출'}
                    </span>
                  </td>
                  <td>{e.fromName ?? <span className="mono tiny muted">{shortAddr(e.from)}</span>}</td>
                  <td>{e.toName ?? <span className="mono tiny muted">{shortAddr(e.to)}</span>}</td>
                  <td className="right">{won(e.amount)}</td>
                  <td className="tiny muted">{new Date(e.at).toLocaleString('ko-KR')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!(entries.data ?? []).length && <div className="muted small mt">기록이 없습니다</div>}
        </div>
      </Card>

      <Card title="열람 이력 — 감사 자체도 감사됩니다">
        <div className="small muted mb">
          현재 PoC에서는 열람 기록이 백엔드 DB에만 남습니다. 온체인 AuditGateway 기록은 실제 Privacy
          Boost 연동 시 추가됩니다 (spec §7.5).
        </div>
        <div className="scroll-x">
          <table>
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
                  <td className="mono tiny">{shortAddr(r.auditor)}</td>
                  <td className="mono tiny">{r.target ? shortAddr(r.target) : '전체'}</td>
                  <td className="tiny muted">{new Date(r.created_at).toLocaleString('ko-KR')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

// ─── 명부 · 동결 · 예산 · 온램프 (spec §13.3) ───────────────────────

const MERCHANT_STATUS = ['None', 'Active', 'Suspended', 'Terminated'];

function Registry({ snapshot, metrics, push, onDone }: any) {
  const [busy, setBusy] = useState('');

  const call = async (label: string, path: string, body: unknown, method = 'POST') => {
    setBusy(label);
    try {
      const r: any = await api(path, { method, body });
      push(`완료 · ${String(r.hash).slice(0, 12)}…`, 'ok');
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
    <div className="col" style={{ gap: 14 }}>
      <SubsidyCard metrics={metrics} busy={busy} call={call} />

      <Card title="사용자 명부 — 실명확인(KYC)">
        <div className="small muted mb">
          KYC가 해제되면 해당 지갑은 지역화폐를 받을 수도, 쓸 수도 없게 됩니다 (전송 훅이 차단).
        </div>
        <div className="scroll-x">
          <table>
            <thead>
              <tr>
                <th>이름</th>
                <th>지자체 지갑</th>
                <th className="right">동작</th>
              </tr>
            </thead>
            <tbody>
              {users.map((s: any) => (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td className="mono tiny">{shortAddr(s.gov)}</td>
                  <td className="right" style={{ whiteSpace: 'nowrap' }}>
                    <button
                      className="btn sec sm"
                      disabled={!!busy}
                      onClick={() => call(s.id, '/admin/kyc', { address: s.gov })}
                    >
                      KYC 1년 등록
                    </button>{' '}
                    <button
                      className="btn err sm"
                      disabled={!!busy}
                      onClick={() => call(s.id, '/admin/kyc', { address: s.gov, revoke: true })}
                    >
                      해제
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="가맹점 명부">
        <div className="small muted mb">
          Suspended·Terminated 가맹점은 결제를 받을 수 없고 정산도 막힙니다. 지역·업종 코드는 PoC에서
          기록만 하고 훅에서 강제하지 않습니다 (spec §4.4).
        </div>
        <div className="scroll-x">
          <table>
            <thead>
              <tr>
                <th>이름</th>
                <th>정산 지갑</th>
                <th className="right">상태 변경</th>
              </tr>
            </thead>
            <tbody>
              {merchants.map((s: any) => (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td className="mono tiny">{shortAddr(s.gov)}</td>
                  <td className="right" style={{ whiteSpace: 'nowrap' }}>
                    {[1, 2, 3].map((st) => (
                      <button
                        key={st}
                        className={`btn ${st === 1 ? 'ok' : st === 2 ? 'sec' : 'err'} sm`}
                        style={{ marginLeft: 4 }}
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
      </Card>

      <Card title="계정 동결 / 강제 회수">
        <div className="small muted mb">
          동결하면 결제·풀 출금·정산을 포함한 전 경로가 즉시 차단됩니다 (도난·분실 대응). 강제 회수는
          동결 후 훅을 우회해 잔액을 회수하며, 모든 호출이 ForcedTransfer 이벤트로 남습니다.
        </div>
        <div className="scroll-x">
          <table>
            <thead>
              <tr>
                <th>역할</th>
                <th>이름</th>
                <th>지갑</th>
                <th className="right">동작</th>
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
                    <td className="mono tiny">{shortAddr(s.gov)}</td>
                    <td className="right" style={{ whiteSpace: 'nowrap' }}>
                      <button
                        className="btn err sm"
                        disabled={!!busy}
                        onClick={() => call(s.id, '/admin/freeze', { address: s.gov, on: true })}
                      >
                        동결
                      </button>{' '}
                      <button
                        className="btn sec sm"
                        disabled={!!busy}
                        onClick={() => call(s.id, '/admin/freeze', { address: s.gov, on: false })}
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
      </Card>

      <Onramp snapshot={snapshot} busy={busy} call={call} />
    </div>
  );
}

function SubsidyCard({ metrics, busy, call }: any) {
  const [amount, setAmount] = useState('10000000');
  const available = metrics?.subsidy?.available;
  return (
    <Card title="할인 예산">
      <div className="small muted mb">
        예산이 소진되면 충전이 <code>SUBSIDY_EXHAUSTED</code>로 실패하고 사용자에게 “금일 판매가
        마감되었습니다”가 표시됩니다 — 현행의 판매 중단과 동일한 동작입니다.
      </div>
      <div className="row">
        <span className="small muted">잔액</span>
        <strong style={{ color: available && BigInt(available) === 0n ? 'var(--err)' : undefined }}>
          {won(available)}
        </strong>
      </div>
      <div className="row mt" style={{ gap: 8 }}>
        <input
          className="input"
          type="number"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
        <button
          className="btn sm"
          disabled={!!busy || !amount}
          onClick={() => call('fund', '/admin/subsidy/fund', { amount })}
        >
          {busy === 'fund' ? <span className="spin" /> : '예산 편성'}
        </button>
      </div>
    </Card>
  );
}

function RegisterMerchant({ busy, call }: any) {
  const [addr, setAddr] = useState('');
  const [region, setRegion] = useState(11110);
  const [biz, setBiz] = useState(5100);
  return (
    <div className="mt">
      <hr className="hr" />
      <div className="small muted mb">신규 가맹점 등록 (시연 1번 — 실명확인 목업)</div>
      <div className="grid c3" style={{ gap: 10 }}>
        <Field label="정산 지갑 주소">
          <input className="input mono" placeholder="0x…" value={addr} onChange={(e) => setAddr(e.target.value)} />
        </Field>
        <Field label="지역 코드">
          <input className="input" type="number" value={region} onChange={(e) => setRegion(+e.target.value)} />
        </Field>
        <Field label="업종 코드">
          <input className="input" type="number" value={biz} onChange={(e) => setBiz(+e.target.value)} />
        </Field>
      </div>
      <button
        className="btn mt"
        disabled={!!busy || !addr.startsWith('0x')}
        onClick={() =>
          call('register', '/admin/merchants', { address: addr, regionCode: region, businessCode: biz })
        }
      >
        {busy === 'register' ? <span className="spin" /> : '가맹점 등록'}
      </button>
    </div>
  );
}

function ForceRecover({ snapshot, busy, call }: any) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('부정사용 회수');
  return (
    <div className="mt">
      <hr className="hr" />
      <div className="small muted mb">강제 회수 — 동결 후 forceTransfer</div>
      <div className="grid c2" style={{ gap: 10 }}>
        <Field label="회수 대상">
          <select className="input" value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="">선택</option>
            {snapshot.map((s: any) => (
              <option key={s.id} value={s.gov}>
                {s.name} — {shortAddr(s.gov)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="회수처">
          <select className="input" value={to} onChange={(e) => setTo(e.target.value)}>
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
          <input className="input" type="number" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="사유 (이벤트에 기록)">
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
      <button
        className="btn err mt"
        disabled={!!busy || !from || !to || !amount}
        onClick={() => call('recover', '/admin/force-recover', { from, to, amount, reason })}
      >
        {busy === 'recover' ? <span className="spin" /> : '동결 후 강제 회수'}
      </button>
    </div>
  );
}

function Onramp({ snapshot, busy, call }: any) {
  const [addr, setAddr] = useState('');
  const [amt, setAmt] = useState('1000000');
  return (
    <Card title="온램프 목업 — 은행 입금 대체">
      <div className="grid c2" style={{ gap: 10 }}>
        <Field label="대상 개인 지갑">
          <select className="input" value={addr} onChange={(e) => setAddr(e.target.value)}>
            <option value="">선택</option>
            {snapshot.map((s: any) => (
              <option key={s.id} value={s.personal}>
                {s.name} — {shortAddr(s.personal)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="금액">
          <input className="input" type="number" value={amt} onChange={(e) => setAmt(e.target.value)} />
        </Field>
      </div>
      <button
        className="btn mt"
        disabled={!!busy || !addr}
        onClick={() => call('onramp', '/admin/onramp', { address: addr, amount: amt })}
      >
        {busy === 'onramp' ? <span className="spin" /> : 'mKRW 발행'}
      </button>
    </Card>
  );
}

// ─── 정책 차단 데모 ─────────────────────────────────────────────────

function Policy() {
  const demo = usePoll<any>(() => api('/admin/policy-demo'), 0, []);
  const d = demo.data;

  return (
    <Card
      title="정책 차단 데모 — 기획서 §5.1 위반 시나리오"
      right={
        <button className="btn sm" onClick={() => void demo.refresh()}>
          다시 실행
        </button>
      }
    >
      <div className="small muted mb">
        퍼블릭 체인에서 지역화폐 정책을 무력화하는 시나리오들을 실제 체인에 시뮬레이션합니다. 전송
        훅이 이를 컨트랙트 레벨에서 차단하므로, 백엔드를 우회해 직접 트랜잭션을 제출해도 막힙니다.
      </div>
      {!d && <div className="muted">실행 중…</div>}
      {d && (
        <>
          <div className={`badge ${d.allPass ? 'ok' : 'err'} mb`} style={{ fontSize: 13 }}>
            {d.allPass ? '전건 통과' : '실패 항목 있음'}
          </div>
          <div className="list">
            {d.results.map((r: any) => (
              <div key={r.id} className="item">
                <div className="row">
                  <span>{r.label}</span>
                  <span className={`badge ${r.pass ? 'ok' : 'err'}`}>
                    {r.blocked ? '차단됨' : '허용됨'} {r.pass ? '✓' : '✗'}
                  </span>
                </div>
                {r.reason && <div className="tiny muted mono mt">{r.reason}</div>}
              </div>
            ))}
          </div>
          <div className="tiny muted mt">
            나머지 시나리오(동결 계정·미가맹 업소·깡 경로)는 Foundry 정책 테스트 18건으로
            검증됩니다 — <code>pnpm contracts:test</code>
          </div>
        </>
      )}
    </Card>
  );
}

// ─── 비용 리포트 ────────────────────────────────────────────────────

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
    <div className="col" style={{ gap: 14 }}>
      <Card title="입력값 — 조폐공사 실제 숫자를 넣으면 즉시 반영됩니다">
        <div className="grid c3" style={{ gap: 10 }}>
          <Field label={`가맹점 수: ${merchants.toLocaleString()}`}>
            <input type="range" min={100} max={50000} step={100} value={merchants}
              onChange={(e) => setMerchants(+e.target.value)} />
          </Field>
          <Field label={`연간 정산일: ${days}`}>
            <input type="range" min={12} max={365} value={days}
              onChange={(e) => setDays(+e.target.value)} />
          </Field>
          <Field label={`연간 충전 건수: ${charges.toLocaleString()}`}>
            <input type="range" min={10000} max={10_000_000} step={10000} value={charges}
              onChange={(e) => setCharges(+e.target.value)} />
          </Field>
        </div>
      </Card>

      {d && (
        <>
          <div className="grid c3">
            <Stat label="현행 연간 비용" value={won(d.annualModel.current.totalKrw)}
              sub={`충전 ${won(d.annualModel.current.chargeFeeKrw)} · 정산 ${won(d.annualModel.current.settlementFeeKrw)}`} />
            <Stat label="토큰화 연간 비용" value={won(d.annualModel.tokenized.totalKrw)} tone="ok"
              sub={`충전 ${won(d.annualModel.tokenized.chargeFeeKrw)} · 정산 ${won(d.annualModel.tokenized.settlementFeeKrw)}`} />
            <Stat label="절감" value={`${d.annualModel.savingPct}%`} tone="ok"
              sub={won(d.annualModel.savingKrw)} />
          </div>

          <Card title="건당 비용">
            <div className="scroll-x">
              <table>
                <thead>
                  <tr><th>구분</th><th className="right">건당 비용</th><th>비고</th></tr>
                </thead>
                <tbody>
                  <tr><td>충전 (온체인)</td><td className="right">{d.perTxKrw.charge}원</td>
                    <td className="tiny muted">gas {num(d.measured.charge?.avgGasUsed ?? 0)}</td></tr>
                  <tr><td>정산 (온체인)</td><td className="right">{d.perTxKrw.redeem}원</td>
                    <td className="tiny muted">gas {num(d.measured.redeem?.avgGasUsed ?? 0)}</td></tr>
                  <tr><td>현행 오픈뱅킹</td><td className="right">{d.perTxKrw.current_openbanking}원</td>
                    <td className="tiny muted">30~50원</td></tr>
                  <tr><td>현행 펌뱅킹</td><td className="right">{d.perTxKrw.current_firmbanking}원</td>
                    <td className="tiny muted">200~500원, D+1~2</td></tr>
                </tbody>
              </table>
            </div>
          </Card>

          <Card title="가정값">
            <div className="tiny muted">{d.assumptions.note}</div>
            <div className="grid c4 mt" style={{ gap: 8 }}>
              <div className="item"><div className="tiny muted">가스 가격</div><div>{d.assumptions.gasPriceGwei} gwei</div></div>
              <div className="item"><div className="tiny muted">ETH/KRW</div><div>{d.assumptions.ethKrw.toLocaleString()}</div></div>
              <div className="item"><div className="tiny muted">오픈뱅킹</div><div>{d.assumptions.openBankingFeeKrw}원</div></div>
              <div className="item"><div className="tiny muted">펌뱅킹</div><div>{d.assumptions.firmBankingFeeKrw}원</div></div>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
