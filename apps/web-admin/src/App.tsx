import { useState } from 'react';
import {
  Card, Stat, PersonaPicker, Toasts, Field, StatusBadge,
  api, idem, clearAuth, getToken, usePoll, useSSE, useToasts, won, num, shortAddr,
  type Persona,
} from '@chak/ui';

type Tab = 'overview' | 'audit' | 'registry' | 'policy' | 'report';

export function App() {
  const [me, setMe] = useState<Persona | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  const { toasts, push } = useToasts();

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

  if (!me) {
    return (
      <div className="console" style={{ maxWidth: 480, paddingTop: 60 }}>
        <Card>
          <PersonaPicker role="admin" title="운영자 콘솔" onPicked={setMe} />
        </Card>
      </div>
    );
  }

  const m = metrics.data;
  const TABS: [Tab, string][] = [
    ['overview', '개요'],
    ['audit', '감사 뷰'],
    ['registry', '명부·동결'],
    ['policy', '정책 차단 데모'],
    ['report', '비용 리포트'],
  ];

  return (
    <div className="console">
      <Toasts toasts={toasts} />
      <div className="row mb">
        <div>
          <div style={{ fontSize: 20, fontWeight: 800 }}>조폐공사 운영자 콘솔</div>
          <div className="tiny muted">지역사랑상품권 토큰화 PoC · web-admin</div>
        </div>
        <button
          className="btn sec sm"
          onClick={() => {
            clearAuth();
            setMe(null);
          }}
        >
          로그아웃
        </button>
      </div>

      <div className="row mb" style={{ justifyContent: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
        {TABS.map(([id, label]) => (
          <button
            key={id}
            className={`btn ${tab === id ? '' : 'sec'} sm`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'overview' && <Overview m={m} snapshot={snapshot.data ?? []} events={events} />}
      {tab === 'audit' && <Audit push={push} />}
      {tab === 'registry' && (
        <Registry snapshot={snapshot.data ?? []} push={push} onDone={() => snapshot.refresh()} />
      )}
      {tab === 'policy' && <Policy />}
      {tab === 'report' && <Report />}
    </div>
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
        <Stat label="할인 예산 잔액" value={won(m.subsidy.available)} sub={`누적 사용 ${won(m.subsidy.pulledTotal)}`} />
        <Stat
          label="결제 승인 지연 (p50)"
          value={m.latency?.payment_preconfirm ? `${m.latency.payment_preconfirm.p50}ms` : '-'}
          sub={m.latency?.payment_preconfirm ? `p95 ${m.latency.payment_preconfirm.p95}ms · 목표 <1000ms` : '표본 없음'}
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
                  <td className="mono tiny">{shortAddr(s.gov)}</td>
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
          결제는 프라이버시 풀 내부에서 처리되어 블록 익스플로러에 나타나지 않습니다. 등록된
          감사자만 아래와 같이 평문 수준으로 열람할 수 있으며, 모든 열람이 기록됩니다.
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

// ─── 명부 · 동결 · 온램프 ───────────────────────────────────────────

function Registry({ snapshot, push, onDone }: any) {
  const [busy, setBusy] = useState('');
  const [onrampAddr, setOnrampAddr] = useState('');
  const [onrampAmt, setOnrampAmt] = useState('1000000');

  const call = async (label: string, path: string, body: unknown) => {
    setBusy(label);
    try {
      const r: any = await api(path, { method: path.includes('merchants') ? 'PATCH' : 'POST', body });
      push(`완료 · ${r.hash?.slice(0, 12)}…`, 'ok');
      onDone();
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      <Card title="계정 동결 / 해제">
        <div className="small muted mb">
          동결하면 결제·풀 출금·정산을 포함한 전 경로가 즉시 차단됩니다 (도난·분실 대응).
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
                    <td className="right">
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
      </Card>

      <Card title="온램프 목업 — 은행 입금 대체">
        <div className="grid c2" style={{ gap: 10 }}>
          <Field label="대상 개인 지갑">
            <select className="input" value={onrampAddr} onChange={(e) => setOnrampAddr(e.target.value)}>
              <option value="">선택</option>
              {snapshot.map((s: any) => (
                <option key={s.id} value={s.personal}>
                  {s.name} — {shortAddr(s.personal)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="금액">
            <input
              className="input"
              type="number"
              value={onrampAmt}
              onChange={(e) => setOnrampAmt(e.target.value)}
            />
          </Field>
        </div>
        <button
          className="btn mt"
          disabled={!!busy || !onrampAddr}
          onClick={() => call('onramp', '/admin/onramp', { address: onrampAddr, amount: onrampAmt })}
        >
          {busy === 'onramp' ? <span className="spin" /> : 'mKRW 발행'}
        </button>
      </Card>
    </div>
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
        퍼블릭 체인에서 지역화폐 정책을 무력화하는 시나리오들을 실제 체인에 시뮬레이션합니다.
        전송 훅이 이를 컨트랙트 레벨에서 차단하므로, 백엔드를 우회해 직접 트랜잭션을
        제출해도 막힙니다.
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
